import { randomUUID } from "crypto";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { limited, sessionLive, verifyTenant } from "../lib/auth-core";
import { platformDb } from "../lib/registry";
import { runAsSchool, schoolRef } from "../lib/tenant";
import { prisma } from "../lib/prisma";

/**
 * "Contact support" from inside a school, above all from its locked screen: so this does NOT use requireAuth (which refuses a
 * suspended or expired school). It still needs a signed-in school login with a live session.
 */
export const supportRouter = Router();

const body = z.object({
  name: z.string().trim().min(2, "Enter your name").max(80),
  phone: z.string().trim().regex(/^\+?[\d\s-]{8,20}$/, "Enter a valid phone number"),
  message: z.string().trim().min(5, "Write a short message").max(1000, "The message is too long (1000 characters at most)"),
});

/** The signed-in school login behind this request (locked schools included); answers 401 itself when there is none. */
async function caller(req: Request, res: Response) {
  const h = req.headers.authorization;
  const claims = h?.startsWith("Bearer ") ? verifyTenant(h.slice(7)) : null;
  if (!claims) return void res.status(401).json({ error: "Invalid or expired token" });
  const live = await sessionLive(claims.sid);
  if (!live?.ok || live.userId !== claims.userId || !live.code || live.code !== claims.sch || !live.schoolId) return void res.status(401).json({ error: "Your session has ended. Please sign in again." });
  return { claims, code: live.code, schoolId: live.schoolId };
}
const waitingOf = async (schoolId: string) =>
  (await platformDb().$queryRawUnsafe<{ name: string; createdAt: Date }[]>(`SELECT name, "createdAt" FROM public."SupportRequest" WHERE "schoolId" = $1 AND status = 'OPEN' ORDER BY "createdAt" DESC LIMIT 1`, schoolId))[0] ?? null;

// Is a message from this school still waiting for an answer? (Who sent it and when, nothing more.)
supportRouter.get("/mine", async (req, res) => {
  const me = await caller(req, res);
  if (me) res.json({ waiting: await waitingOf(me.schoolId) });
});

// One waiting message per school: another can be sent once the platform admin has marked it done.
supportRouter.post("/", async (req, res) => {
  const me = await caller(req, res);
  if (!me) return;
  const { claims, code, schoolId } = me;
  const r = body.safeParse(req.body);
  if (!r.success) return void res.status(400).json({ error: r.error.issues[0].message });
  if (limited(`support:${schoolId}:${claims.userId}`, 5, 60 * 60_000)) return void res.status(429).json({ error: "You have sent several messages already. We will get back to you." });
  const user = await runAsSchool(schoolRef(code), () => prisma.user.findUnique({ where: { id: claims.userId }, select: { username: true, role: true, status: true } }));
  if (!user || user.status !== "ACTIVE") return void res.status(401).json({ error: "This login is turned off" });
  const added = await platformDb().$executeRawUnsafe(
    `INSERT INTO public."SupportRequest"(id, "schoolId", username, role, name, phone, message) SELECT $1,$2,$3,$4,$5,$6,$7
     WHERE NOT EXISTS (SELECT 1 FROM public."SupportRequest" WHERE "schoolId" = $2 AND status = 'OPEN')`,
    randomUUID(), schoolId, user.username, user.role, r.data.name, r.data.phone, r.data.message,
  );
  if (!added) return void res.status(409).json({ error: "Your school has already contacted support. We will get back to you." });
  res.status(201).json({ ok: true });
});
