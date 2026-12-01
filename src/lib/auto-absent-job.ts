import { prisma } from "./prisma";
import { forEachSchool } from "./schools";
import { istNow } from "./rfid";
import { whyNotAbsent } from "./auto-absent";

/** Marks every active student with no record for `date` as Absent. Returns how many were marked. */
export async function markAbsentFor(date: string, db: Pick<typeof prisma, "student" | "attendanceRecord"> = prisma): Promise<number> {
  const students = await db.student.findMany({
    // Coaching-only students are left out: they may not come every day.
    where: { status: "ACTIVE", transferredOn: null, studentType: { not: "COACHING_ONLY" } },
    select: { id: true },
  });
  const res = await db.attendanceRecord.createMany({
    data: students.map((s) => ({ studentId: s.id, date: new Date(date), status: "ABSENT" as const, note: "Auto-marked absent (no card tap)" })),
    skipDuplicates: true, // students who already have a mark are untouched
  });
  return res.count;
}

let running = false;
/** Called once a minute by the server. Safe to call often: it only acts once per day, after the set time. */
export async function autoAbsentTick() {
  if (running) return;
  running = true;
  try {
    const st = await prisma.deviceState.findUnique({ where: { id: "main" } });
    if (!st?.autoAbsentAt) return;
    const now = istNow();
    const rfidTapsToday = await prisma.attendanceRecord.count({ where: { date: new Date(now.date), method: "RFID" } });
    const why = whyNotAbsent({ autoAbsentAt: st.autoAbsentAt, lastRunOn: st.lastAutoAbsentOn, now, rfidTapsToday });
    if (why) return;
    const marked = await markAbsentFor(now.date);
    await prisma.deviceState.update({ where: { id: "main" }, data: { lastAutoAbsentOn: now.date } });
    console.log(`auto-absent ${now.date}: marked ${marked} students absent`);
  } catch (e) {
    console.error("auto-absent failed", e);
  } finally {
    running = false;
  }
}

/** Once a minute, for every active school, each in its own school context. */
export const startAutoAbsentJob = () => void setInterval(() => void forEachSchool(async () => autoAbsentTick()), 60_000).unref();
