import { Router } from "express";
import { randomUUID, timingSafeEqual } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { cardCandidates, istNow, listUnknown, processScan, rememberUnknown, resolveTapTime, sortTaps, type ScanResult } from "../lib/rfid";

// The attendance machine calls this without a login: it proves itself with the secret DEVICE_KEY (header X-Device-Key).
export const deviceRouter = Router();

// Accepts DEVICE_KEY and DEVICE_KEY_NEW (each may hold several keys separated by commas). Having two lets the
// key be replaced with no gap: add the new one, update the machine, then remove the old one.
const deviceKeys = () =>
  [process.env.DEVICE_KEY, process.env.DEVICE_KEY_NEW]
    .flatMap((k) => (k ?? "").split(","))
    .map((k) => k.trim())
    .filter(Boolean);

deviceRouter.use((req, res, next) => {
  const keys = deviceKeys();
  if (keys.length === 0) return void res.status(503).json({ error: "Card scanning is not set up on this server" });
  const got = Buffer.from(String(req.header("x-device-key") ?? ""));
  const ok = keys.some((k) => {
    const want = Buffer.from(k);
    return got.length === want.length && timingSafeEqual(got, want);
  });
  if (!ok) return void res.status(401).json({ error: "Wrong device key" });
  next();
});

// The machine pings every ~40 s: it proves the machine is alive, reports its Wi-Fi signal and how many taps it
// holds, and gets the exact time back (the machine has no clock of its own).
let lastScanAt = 0; // a tap also counts as "machine alive"
deviceRouter.post("/ping", async (req, res) => {
  const rssi = Number.isInteger(req.body?.rssi) ? Math.max(-120, Math.min(0, req.body.rssi)) : null;
  const queued = Number.isInteger(req.body?.queued) ? Math.max(0, Math.min(100000, req.body.queued)) : 0;
  await prisma.deviceState.upsert({
    where: { id: "main" },
    create: { id: "main", lastSeen: new Date(), rssi, queued },
    update: { lastSeen: new Date(), rssi, queued },
  });
  res.json({ ok: true, epoch: Math.floor(Date.now() / 1000), time: istNow().time });
});

// Keep one database connection open: opening a new one after a quiet spell costs 2-3 seconds on the first tap.
setInterval(() => void prisma.$queryRaw`SELECT 1`.catch(() => {}), 30_000).unref();

// The database is far from the server (~0.2 s per query), so a tap is kept to as few queries as possible:
// the late cutoff is cached, the student and today's record come in ONE query, and the save is ONE query.
let lateCache = { value: "09:00", at: 0 };
async function lateAfter() {
  if (Date.now() - lateCache.at > 60_000) {
    const s = await prisma.schoolSettings.findUnique({ where: { id: "singleton" }, select: { lateAfter: true } });
    lateCache = { value: s?.lateAfter ?? "09:00", at: Date.now() };
  }
  return lateCache.value;
}

/** Marks (or corrects) a student's attendance for a day with a single database query. */
export function saveRfidAttendance(studentId: string, date: string, status: "PRESENT" | "LATE" | "HALF_DAY", time: string) {
  return prisma.$executeRaw`
    INSERT INTO "AttendanceRecord" ("id", "studentId", "date", "status", "checkInTime", "method")
    VALUES (${randomUUID()}, ${studentId}, ${date}::date, ${status}::"AttendanceStatus", ${time}, 'RFID'::"CheckInMethod")
    ON CONFLICT ("studentId", "date")
    DO UPDATE SET "status" = EXCLUDED."status", "checkInTime" = EXCLUDED."checkInTime", "method" = 'RFID'::"CheckInMethod"`;
}

/** Handles one card tap that happened at `at` (seconds since 1970; anything unusable means "now"). */
async function handleTap(uid: unknown, card: unknown, at: unknown): Promise<ScanResult | { error: string }> {
  const candidates = cardCandidates({ uid: typeof uid === "string" ? uid : undefined, card: typeof card === "string" ? card : undefined });
  if (!candidates.length) return { error: "Send uid (hex) or card (digits)" };

  lastScanAt = Date.now();
  const now = istNow(resolveTapTime(at));
  let today: { status: string; checkInTime: string | null; checkOutTime: string | null } | null = null; // fetched together with the student
  const out = await processScan(
    {
      lateAfter: await lateAfter(),
      findStudent: async (c) => {
        // the student AND that day's attendance record in ONE query
        const rows = await prisma.$queryRaw<
          { id: string; name: string; status: string; transferredOn: string | null; recStatus: string | null; recTime: string | null; recOut: string | null }[]
        >`SELECT s."id", s."name", s."status"::text AS "status", s."transferredOn", a."status"::text AS "recStatus", a."checkInTime" AS "recTime", a."checkOutTime" AS "recOut"
          FROM "Student" s
          LEFT JOIN "AttendanceRecord" a ON a."studentId" = s."id" AND a."date" = ${now.date}::date
          WHERE s."rfidNo" IN (${Prisma.join(c)})
          LIMIT 1`;
        const s = rows[0];
        today = s?.recStatus ? { status: s.recStatus, checkInTime: s.recTime, checkOutTime: s.recOut } : null;
        return s && { id: s.id, name: s.name, active: s.status === "ACTIVE" && !s.transferredOn };
      },
      findRecord: async () => today,
      save: async (studentId, date, status, time) => {
        await saveRfidAttendance(studentId, date, status, time);
      },
      saveCheckout: async (studentId, date, time) => {
        await prisma.$executeRaw`UPDATE "AttendanceRecord" SET "checkOutTime" = ${time} WHERE "studentId" = ${studentId} AND "date" = ${date}::date`;
      },
    },
    candidates,
    now,
  );
  if (out.result === "UNKNOWN") rememberUnknown(candidates);
  return out;
}

// POST /device/scan  body: { uid: "20DEA1D3" }  (raw card UID in hex)  or  { card: "551243219" }  (card number),
// optional { at } = when the tap happened (a machine that was offline sends it later).
// Always answers with two short lines for the machine's screen: { result, line1, line2 }.
deviceRouter.post("/scan", async (req, res) => {
  const out = await handleTap(req.body?.uid, req.body?.card, req.body?.at);
  if ("error" in out) return void res.status(400).json({ error: out.error, line1: "BAD CARD", line2: "DATA" });
  res.json(out);
});

// POST /device/batch  body: { taps: [{ uid, at }] }  (up to 50). The machine sends the taps it kept while it
// was offline. They are applied oldest first, so check-in and check-out come out the same as if it had been online.
deviceRouter.post("/batch", async (req, res) => {
  const taps = Array.isArray(req.body?.taps) ? (req.body.taps as { uid?: unknown; at?: unknown }[]) : null;
  if (!taps || taps.length > 50) return void res.status(400).json({ error: "Send taps: [...] with at most 50 taps" });
  let done = 0;
  let skipped = 0;
  for (const t of sortTaps(taps)) {
    const out = await handleTap(t?.uid, undefined, t?.at);
    if ("error" in out) skipped++; // a garbled tap is dropped, it must not block the rest
    else done++;
  }
  res.json({ ok: true, done, skipped });
});

// ---- for the admin screens (login required, mounted separately) ----
export const deviceAdminRouter = Router();

// GET /device-admin/status -> is the machine alive, how strong is its Wi-Fi, how many taps wait on it
deviceAdminRouter.get("/status", async (_req, res) => {
  const st = await prisma.deviceState.findUnique({ where: { id: "main" } });
  const seenMs = Math.max(st?.lastSeen?.getTime() ?? 0, lastScanAt);
  res.json({
    lastSeen: seenMs ? new Date(seenMs).toISOString() : null,
    online: seenMs > 0 && Date.now() - seenMs < 3 * 60_000, // pings come every ~40 s
    rssi: st?.rssi ?? null,
    queued: st?.queued ?? 0,
  });
});

deviceAdminRouter.get("/settings", async (_req, res) => {
  const st = await prisma.deviceState.findUnique({ where: { id: "main" } });
  res.json({ autoAbsentAt: st?.autoAbsentAt ?? null, lastAutoAbsentOn: st?.lastAutoAbsentOn ?? null });
});

// PUT /device-admin/settings  body: { autoAbsentAt: "HH:MM" | null }
deviceAdminRouter.put("/settings", async (req, res) => {
  const v = req.body?.autoAbsentAt;
  if (v !== null && !(typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v))) return void res.status(400).json({ error: "Time must look like 10:30, or null to switch it off" });
  const st = await prisma.deviceState.upsert({
    where: { id: "main" },
    create: { id: "main", autoAbsentAt: v },
    update: { autoAbsentAt: v },
  });
  res.json({ autoAbsentAt: st.autoAbsentAt, lastAutoAbsentOn: st.lastAutoAbsentOn });
});

export { listUnknown };
