import { randomUUID } from "crypto";
import { NextFunction, Request, Response, Router } from "express";
import bcrypt from "bcryptjs";
import QRCode from "qrcode";
import { platformDb, schemaOf } from "../lib/registry";
import { insights } from "../lib/insights";
import {
  ACCESS_SECONDS, dropAuthCache, PASSWORD_RULE, clearRefreshCookie, clientIp, createSession, enableTotp, isMobile, limited, newTotpSecret, otpauthUrl, platformAudit, readCookie, removeTotp, revokeSession, rotateSession,
  saveTotp, sessionLive, setRefreshCookie, signSuper, strongPassword, totpOf, verifySuper, signTenant, verifyTotp,
} from "../lib/auth-core";
import { SchoolError, addCharge, deleteCharge, applyPlan, deletePlan, listPlans, savePlan, addPayment, changeLogin, deletePayment, need, setBranding, setPlan, createSchool, deleteSchool, migrateAll, overview, rename, resetAdmin, rotateDeviceKey, setModules, setStatus } from "../lib/school-admin";
import { expired, getSchool, listSchools, today } from "../lib/schools";
import { revokeSchoolSessions, cached } from "../lib/auth-core";
import { CATALOG, expandModules } from "../lib/policy";
import { runAsSchool, schoolRef, clientFor } from "../lib/tenant";
import { auditNow } from "../middleware/audit";
import { issueTenantSession } from "./auth";

/**
 * The platform admin's API (create and manage schools). Its token is signed with a different key from school logins, so a
 * school token can't be used here and this one can't be used inside a school.
 */
export const superRouter = Router();
const COOKIE = "super_refresh";
const DUMMY = bcrypt.hashSync("not-a-real-password", 10);
const q = <T>(sql: string, ...p: unknown[]) => platformDb().$queryRawUnsafe<T[]>(sql, ...p);

type Sup = { id: string; username: string; passwordHash: string; status: string; role: string };

async function issueSuper(req: Request, res: Response, s: Sup) {
  const sess = await createSession({ kind: "SUPER", schoolId: null, userId: s.id, ip: clientIp(req), userAgent: req.headers["user-agent"] });
  const body: Record<string, unknown> = { token: signSuper({ sid: sess.sid, name: s.username }), expiresIn: ACCESS_SECONDS, username: s.username, kind: "super", user: { id: s.id, username: s.username, role: "SUPER" } };
  if (isMobile(req)) body.refreshToken = sess.refresh;
  else setRefreshCookie(res, COOKIE, "/super", sess.refresh);
  return body;
}

/**
 * Signs a platform admin in. Returns false when no platform admin has this username (so the caller can treat it as an unknown
 * user); otherwise it answers the request itself (200, 401, 429…) and returns true. Used by the one login form (/auth/login)
 * and by /super/login.
 */
export async function superLogin(req: Request, res: Response, input: { username: string; password: string; totp?: string }): Promise<boolean> {
  const { username, password, totp } = input;
  const [s] = await q<Sup>(`SELECT id, username, "passwordHash", status FROM public."SuperAdmin" WHERE lower(username) = lower($1)`, username);
  if (!s) return false;
  if (limited(`super:ip:${clientIp(req)}`, 10, 10 * 60_000) || limited(`super:user:${username.toLowerCase()}`, 5, 10 * 60_000)) {
    res.status(429).json({ error: "Too many attempts. Please wait a few minutes." });
    return true;
  }
  if (!(await bcrypt.compare(password, s.passwordHash)) || s.status !== "ACTIVE") {
    res.status(401).json({ error: "Invalid credentials" });
    return true;
  }
  const t = await totpOf("super", s.id);
  if (t?.enabled) {
    if (!totp) {
      res.status(401).json({ error: "Enter the 6-digit code from your authenticator app", totpRequired: true });
      return true;
    }
    if (limited(`totp:super:${s.id}`, 6, 10 * 60_000) || !verifyTotp(t.secret, String(totp))) {
      res.status(401).json({ error: "That code is wrong or expired", totpRequired: true });
      return true;
    }
  }
  await platformAudit(s.username, "super.login", null, { ip: clientIp(req) });
  res.json(await issueSuper(req, res, s));
  return true;
}

superRouter.post("/login", async (req, res) => {
  const { username, password, totp } = (req.body ?? {}) as { username?: string; password?: string; totp?: string };
  if (typeof username !== "string" || typeof password !== "string" || !username || !password || username.length > 100) return void res.status(400).json({ error: "username and password required" });
  if (!(await superLogin(req, res, { username, password, totp }))) {
    await bcrypt.compare(password, DUMMY);
    res.status(401).json({ error: "Invalid credentials" });
  }
});

superRouter.post("/refresh", async (req, res) => {
  const token = isMobile(req) ? String(req.body?.refreshToken ?? "") : readCookie(req, COOKIE) ?? "";
  const r = token ? await rotateSession(token, "SUPER") : null;
  if (!r || r === "reuse") {
    clearRefreshCookie(res, COOKIE, "/super");
    return void res.status(401).json({ error: "Please sign in again." });
  }
  const [s] = await q<Sup>(`SELECT id, username, "passwordHash", status FROM public."SuperAdmin" WHERE id = $1`, r.session.userId);
  if (!s || s.status !== "ACTIVE") {
    await revokeSession(r.session.id);
    return void res.status(401).json({ error: "Please sign in again." });
  }
  const body: Record<string, unknown> = { token: signSuper({ sid: r.session.id, name: s.username }), expiresIn: ACCESS_SECONDS, username: s.username, kind: "super", user: { id: s.id, username: s.username, role: "SUPER" } };
  if (r.refresh) {
    if (isMobile(req)) body.refreshToken = r.refresh;
    else setRefreshCookie(res, COOKIE, "/super", r.refresh);
  }
  res.json(body);
});

superRouter.post("/logout", async (req, res) => {
  const sid = (isMobile(req) ? String(req.body?.refreshToken ?? "") : readCookie(req, COOKIE) ?? "").split(".")[0];
  if (sid) {
    // Signing out of the platform also ends the school views opened with this platform login's name.
    await platformDb().$executeRawUnsafe(
      `UPDATE public."Session" t SET "revokedAt" = now() FROM public."Session" p JOIN public."SuperAdmin" a ON a.id = p."userId"
       WHERE p.id = $1 AND p.kind = 'SUPER' AND t.kind = 'TENANT' AND t."impersonatedBy" = a.username AND t."revokedAt" IS NULL`, sid);
    await revokeSession(sid);
  }
  clearRefreshCookie(res, COOKIE, "/super");
  res.json({ ok: true });
});

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      super?: { id: string; name: string; sid: string; role: string };
    }
  }
}

/** Everything below needs a platform token with a live platform session. */
async function requireSuper(req: Request, res: Response, next: NextFunction) {
  const h = req.headers.authorization;
  const c = h?.startsWith("Bearer ") ? verifySuper(h.slice(7)) : null;
  if (!c) return void res.status(401).json({ error: "Invalid or expired token" });
  const live = await sessionLive(c.sid);
  if (!live?.ok || live.schoolId !== null) return void res.status(401).json({ error: "Your session has ended. Please sign in again." });
  const [me] = await cached(`sa:${live.userId}`, 5000, () => q<{ role: string; status: string }>(`SELECT role, status FROM public."SuperAdmin" WHERE id = $1`, live.userId));
  if (!me || me.status !== "ACTIVE") return void res.status(401).json({ error: "This login is turned off" });
  req.super = { id: live.userId, name: c.name, sid: c.sid, role: me.role };
  // A support login may look at everything but change nothing except its own password and two-step sign-in.
  const own = /^\/(password|2fa\/(setup|enable|disable)|me\/sessions\/[\w-]+(\/sign-out)?)\/?$/i.test(req.path);
  if (me.role !== "OWNER" && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !own) return void res.status(403).json({ error: "A support login can view but not change anything" });
  next();
}
superRouter.use(requireSuper);

const fail = (res: Response, e: unknown) => {
  if (e instanceof SchoolError) return void res.status(e.status).json({ error: e.message });
  throw e;
};
const sid = async (code: string) => (await getSchool(code))?.id ?? null;

superRouter.get("/modules", (_req, res) => res.json({ catalog: CATALOG }));
superRouter.get("/schools", async (_req, res) => {
  res.json((await listSchools()).map(({ deviceKeyHash: _h, ...s }) => ({ ...s, modules: expandModules(s.modules) })));
});
superRouter.get("/schools/:code", async (req, res) => {
  try {
    res.json(await overview(req.params.code));
  } catch (e) {
    fail(res, e);
  }
});

// Creates a school. The machine key is in the answer ONCE; only its hash is kept.
superRouter.post("/schools", async (req, res) => {
  try {
    const { school, deviceKey } = await createSchool(req.body ?? {});
    await platformAudit(req.super!.name, "school.create", school.id, { code: school.code });
    const { deviceKeyHash: _h, ...safe } = school;
    res.status(201).json({ school: safe, deviceKey });
  } catch (e) {
    fail(res, e);
  }
});

superRouter.patch("/schools/:code", async (req, res) => {
  try {
    const { name, status, modules, plan, studentLimit, expiresOn } = (req.body ?? {}) as { name?: string; status?: string; modules?: string[]; plan?: string; studentLimit?: number | null; expiresOn?: string | null };
    const id = await sid(req.params.code);
    if (!id) throw new SchoolError("School not found", 404);
    if (name !== undefined) await rename(req.params.code, name);
    if (modules !== undefined) await setModules(req.params.code, modules);
    if (status !== undefined) {
      if (status !== "ACTIVE" && status !== "SUSPENDED") throw new SchoolError("status: ACTIVE or SUSPENDED");
      await setStatus(req.params.code, status);
    }
    if (plan !== undefined || studentLimit !== undefined || expiresOn !== undefined) await setPlan(req.params.code, { plan, studentLimit, expiresOn });
    await platformAudit(req.super!.name, "school.update", id, { name, status, modules, plan, studentLimit, expiresOn });
    res.json(await overview(req.params.code));
  } catch (e) {
    fail(res, e);
  }
});

superRouter.post("/schools/:code/reset-admin", async (req, res) => {
  try {
    const { username, newPassword } = (req.body ?? {}) as { username?: string; newPassword?: string };
    const user = await resetAdmin(req.params.code, username, String(newPassword ?? ""));
    await platformAudit(req.super!.name, "school.reset-admin", await sid(req.params.code), { user });
    res.json({ ok: true, username: user });
  } catch (e) {
    fail(res, e);
  }
});

superRouter.post("/schools/:code/device-key", async (req, res) => {
  try {
    const key = await rotateDeviceKey(req.params.code);
    await platformAudit(req.super!.name, "school.device-key", await sid(req.params.code));
    res.json({ deviceKey: key });
  } catch (e) {
    fail(res, e);
  }
});

superRouter.delete("/schools/:code", async (req, res) => {
  try {
    const id = await sid(req.params.code);
    await deleteSchool(req.params.code, String(req.body?.confirm ?? ""));
    await platformAudit(req.super!.name, "school.delete", id, { code: req.params.code });
    res.status(204).send();
  } catch (e) {
    fail(res, e);
  }
});

// Enter a school as its admin. Allowed, but recorded in the platform log AND in the school's own audit trail.
superRouter.post("/schools/:code/impersonate", async (req, res) => {
  const school = await getSchool(req.params.code);
  if (!school) return void res.status(404).json({ error: "School not found" });
  if (school.status !== "ACTIVE") return void res.status(409).json({ error: "This school is suspended" });
  const admin = await runAsSchool(schoolRef(school.code), () =>
    clientFor(schoolRef(school.code)).user.findFirst({ where: { role: "ADMIN", status: "ACTIVE", pageAccess: { isEmpty: true } }, include: { staff: true, student: true }, orderBy: { createdAt: "asc" } }),
  );
  if (!admin) return void res.status(404).json({ error: "No active admin login in that school" });
  await platformAudit(req.super!.name, "school.impersonate", school.id, { as: admin.username });
  await auditNow(school.code, { userId: admin.id, username: `${req.super!.name} (impersonating)`, role: "ADMIN", impersonatedBy: req.super!.name, path: "/super/impersonate", detail: { as: admin.username } });
  res.json(await issueTenantSession(req, res, school, admin, req.super!.name, req.body?.tab === true));
});

// A new short login for a school the platform admin already has open in a tab (same visit, so no new audit entry). Only
// their own visit, only while the school is active, and for at most 12 hours from when it was opened.
superRouter.post("/schools/:code/renew", async (req, res) => {
  const school = await getSchool(req.params.code);
  if (!school || school.status !== "ACTIVE") return void res.status(409).json({ error: "This school can't be opened now" });
  const sidIn = String(req.body?.sid ?? "");
  const [s] = await q<{ userId: string }>(
    `UPDATE public."Session" SET "expiresAt" = now() + interval '30 days' WHERE id = $1 AND kind = 'TENANT' AND "schoolId" = $2 AND "impersonatedBy" = $3
     AND "revokedAt" IS NULL AND "createdAt" > now() - interval '12 hours' RETURNING "userId"`, sidIn, school.id, req.super!.name);
  if (!s) return void res.status(401).json({ error: "This visit has ended. Open the school again." });
  const u = await runAsSchool(schoolRef(school.code), () => clientFor(schoolRef(school.code)).user.findUnique({ where: { id: s.userId } }));
  if (!u || u.status !== "ACTIVE" || u.role !== "ADMIN") return void res.status(401).json({ error: "That admin login is no longer active" });
  res.json({ token: signTenant({ userId: u.id, role: u.role, staffId: u.staffId, studentId: u.studentId, sid: sidIn, sch: school.code, imp: req.super!.name }) });
});
superRouter.post("/schools/:code/close-view", async (req, res) => {
  await platformDb().$executeRawUnsafe(`UPDATE public."Session" SET "revokedAt" = now() WHERE id = $1 AND kind = 'TENANT' AND "impersonatedBy" = $2 AND "revokedAt" IS NULL`, String(req.body?.sid ?? ""), req.super!.name);
  dropAuthCache();
  res.json({ ok: true });
});

superRouter.post("/migrate-all", async (req, res) => {
  const r = await migrateAll();
  await platformAudit(req.super!.name, "migrate-all", null, r);
  res.json(r);
});

// The platform log, newest first, optionally for one school, one kind of action and a date range (YYYY-MM-DD, India time).
superRouter.get("/audit", async (req, res) => {
  const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 100));
  const where: string[] = [];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => where.push(sql.replace("?", `$${args.push(v)}`));
  const str = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string).slice(0, 60) : "");
  if (str("school")) add(`"schoolId" = ?`, `sch_${str("school")}`);
  if (str("action")) add(`action = ?`, str("action"));
  if (/^\d{4}-\d{2}-\d{2}$/.test(str("from"))) add(`(at AT TIME ZONE 'Asia/Kolkata')::date >= ?::date`, str("from"));
  if (/^\d{4}-\d{2}-\d{2}$/.test(str("to"))) add(`(at AT TIME ZONE 'Asia/Kolkata')::date <= ?::date`, str("to"));
  const rows = await q(`SELECT id::text, at, actor, "schoolId", action, detail FROM public."AuditLog" ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY "AuditLog".at DESC, "AuditLog".id DESC LIMIT ${limit}`, ...args);
  const actions = await q<{ action: string }>(`SELECT DISTINCT action FROM public."AuditLog" ORDER BY 1`);
  res.json({ rows, actions: actions.map((a) => a.action) });
});

superRouter.get("/me", async (req, res) => {
  res.json({ id: req.super!.id, username: req.super!.name, role: req.super!.role, twoStep: !!(await totpOf("super", req.super!.id))?.enabled });
});
// Where this platform admin is signed in, and signing those places out (their own logins only).
superRouter.get("/me/sessions", async (req, res) => {
  const rows = await q<{ id: string }>(
    `SELECT id, "createdAt", "expiresAt" - interval '30 days' AS "lastUsed", ip, "userAgent" FROM public."Session"
     WHERE kind = 'SUPER' AND "userId" = $1 AND "revokedAt" IS NULL AND "expiresAt" > now() ORDER BY "lastUsed" DESC LIMIT 100`, req.super!.id);
  res.json(rows.map((r) => ({ ...r, current: r.id === req.super!.sid })));
});
const signOutMine = async (req: Request, only: string | null) => {
  await platformDb().$executeRawUnsafe(
    `UPDATE public."Session" SET "revokedAt" = now() WHERE kind = 'SUPER' AND "userId" = $1 AND id <> $2 AND ($3::text IS NULL OR id = $3) AND "revokedAt" IS NULL`,
    req.super!.id, req.super!.sid, only);
  dropAuthCache();
};
superRouter.post("/me/sessions/sign-out-others", async (req, res) => void (await signOutMine(req, null), res.json({ ok: true })));
superRouter.post("/me/sessions/:id/sign-out", async (req, res) => void (await signOutMine(req, req.params.id), res.json({ ok: true })));

/* Branding and plan payments */
superRouter.put("/schools/:code/branding", async (req, res) => {
  try {
    await setBranding(req.params.code, req.body ?? {});
    await platformAudit(req.super!.name, "school.branding", await sid(req.params.code), { fields: Object.keys(req.body ?? {}) });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});
superRouter.post("/schools/:code/payments", async (req, res) => {
  try {
    await addPayment(req.params.code, req.super!.name, req.body ?? {});
    await platformAudit(req.super!.name, "payment.add", await sid(req.params.code), { amount: req.body?.amount, extendTo: req.body?.extendTo });
    res.status(201).json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});
superRouter.delete("/schools/:code/payments/:id", async (req, res) => {
  try {
    await deletePayment(req.params.code, req.params.id);
    await platformAudit(req.super!.name, "payment.delete", await sid(req.params.code), { id: req.params.id });
    res.status(204).send();
  } catch (e) {
    fail(res, e);
  }
});
superRouter.post("/schools/:code/charges", async (req, res) => {
  try {
    await addCharge(req.params.code, req.super!.name, req.body ?? {});
    await platformAudit(req.super!.name, "charge.add", await sid(req.params.code), { amount: req.body?.amount });
    res.status(201).json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});
superRouter.delete("/schools/:code/charges/:id", async (req, res) => {
  try {
    await deleteCharge(req.params.code, req.params.id);
    await platformAudit(req.super!.name, "charge.delete", await sid(req.params.code), { id: req.params.id });
    res.status(204).send();
  } catch (e) {
    fail(res, e);
  }
});

/* Plan templates */
superRouter.get("/plans", async (_req, res) => void res.json(await listPlans()));
const planChange = (action: string, job: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    await job(req);
    await platformAudit(req.super!.name, action, null, { id: req.params.id, name: req.body?.name });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
};
superRouter.post("/plans", planChange("plan.add", (req) => savePlan(req.body ?? {})));
superRouter.put("/plans/:id", planChange("plan.update", (req) => savePlan(req.body ?? {}, req.params.id)));
superRouter.delete("/plans/:id", planChange("plan.delete", (req) => deletePlan(req.params.id)));
superRouter.post("/schools/:code/apply-plan", async (req, res) => {
  try {
    const r = await applyPlan(req.params.code, req.super!.name, String(req.body?.planId ?? ""), { record: req.body?.recordPayment === true, mode: String(req.body?.mode ?? "") });
    await platformAudit(req.super!.name, "plan.apply", await sid(req.params.code), r);
    res.json(r);
  } catch (e) {
    fail(res, e);
  }
});

/* A school's logins */
const loginChange = (action: string, change: (b: Record<string, unknown>) => Parameters<typeof changeLogin>[2]) => async (req: Request, res: Response) => {
  try {
    const username = await changeLogin(req.params.code, req.params.id, change(req.body ?? {}));
    await platformAudit(req.super!.name, action, await sid(req.params.code), { user: username });
    await auditNow(req.params.code, { username: `${req.super!.name} (platform)`, impersonatedBy: req.super!.name, path: `/super/${action}`, detail: { user: username } });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
};
superRouter.patch("/schools/:code/users/:id", loginChange("login.update", (b) => ({ status: b.status, password: b.password })));
superRouter.post("/schools/:code/users/:id/reset-2fa", loginChange("login.reset-2fa", () => ({ reset2fa: true })));
superRouter.post("/schools/:code/users/:id/sign-out", loginChange("login.sign-out", () => ({ signOut: true })));
superRouter.post("/schools/:code/sign-out", async (req, res) => {
  try {
    const s = await need(req.params.code);
    await revokeSchoolSessions(s.id);
    await platformAudit(req.super!.name, "school.sign-out", s.id);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

/* Platform admins */
superRouter.get("/admins", async (_req, res) => {
  res.json(await q(`SELECT a.id, a.username, a.role, a.status, a."createdAt",
    (SELECT max(s."createdAt") FROM public."Session" s WHERE s.kind = 'SUPER' AND s."userId" = a.id) AS "lastLogin",
    coalesce((SELECT t.enabled FROM public."UserTotp" t WHERE t.scope = 'super' AND t."userId" = a.id), false) AS "twoStep",
    (SELECT count(*)::int FROM public."Session" s WHERE s.kind = 'SUPER' AND s."userId" = a.id AND s."revokedAt" IS NULL AND s."expiresAt" > now()) AS devices
    FROM public."SuperAdmin" a ORDER BY a."createdAt"`));
});
superRouter.post("/admins", async (req, res) => {
  const { username, password, role } = (req.body ?? {}) as { username?: string; password?: string; role?: string };
  const name = String(username ?? "").trim();
  if (!/^\S{3,40}$/.test(name)) return void res.status(400).json({ error: "username: 3-40 characters, no spaces" });
  if (!strongPassword(String(password ?? ""), 12)) return void res.status(400).json({ error: "Password: at least 12 characters, with letters and digits" });
  if (role !== "OWNER" && role !== "SUPPORT") return void res.status(400).json({ error: "role: OWNER or SUPPORT" });
  // One login form for everyone: the name must not belong to a school login either.
  const n = await platformDb().$executeRawUnsafe(
    `INSERT INTO public."SuperAdmin"(id, username, "passwordHash", role) SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM public."UserDirectory" WHERE lower(username) = lower($2)) ON CONFLICT DO NOTHING`,
    randomUUID(), name, await bcrypt.hash(String(password), 10), role,
  );
  if (!n) return void res.status(409).json({ error: "username: Already taken" });
  await platformAudit(req.super!.name, "admin.add", null, { username: name, role });
  res.status(201).json({ ok: true });
});
// Role, turning the login off or on, a new password, removing two-step sign-in, signing out. Never your own login (that is
// done on My account), so an active owner always remains: the one making the change.
superRouter.patch("/admins/:id", async (req, res) => {
  if (req.params.id === req.super!.id) return void res.status(400).json({ error: "Change your own login under My account" });
  const { role, status, password, reset2fa, signOut } = (req.body ?? {}) as { role?: string; status?: string; password?: string; reset2fa?: boolean; signOut?: boolean };
  if (role !== undefined && role !== "OWNER" && role !== "SUPPORT") return void res.status(400).json({ error: "role: OWNER or SUPPORT" });
  if (status !== undefined && status !== "ACTIVE" && status !== "INACTIVE") return void res.status(400).json({ error: "status: ACTIVE or INACTIVE" });
  if (password !== undefined && !strongPassword(String(password), 12)) return void res.status(400).json({ error: "Password: at least 12 characters, with letters and digits" });
  const [a] = await q<{ username: string }>(
    `UPDATE public."SuperAdmin" SET role = coalesce($2, role), status = coalesce($3, status), "passwordHash" = coalesce($4, "passwordHash") WHERE id = $1 RETURNING username`,
    req.params.id, role ?? null, status ?? null, password ? await bcrypt.hash(String(password), 10) : null,
  );
  if (!a) return void res.status(404).json({ error: "Admin not found" });
  if (reset2fa === true) await platformDb().$executeRawUnsafe(`DELETE FROM public."UserTotp" WHERE scope = 'super' AND "userId" = $1`, req.params.id);
  if (role || password || status === "INACTIVE" || reset2fa === true || signOut === true)
    await platformDb().$executeRawUnsafe(`UPDATE public."Session" SET "revokedAt" = now() WHERE kind = 'SUPER' AND "userId" = $1 AND "revokedAt" IS NULL`, req.params.id);
  dropAuthCache();
  await platformAudit(req.super!.name, "admin.update", null, { username: a.username, role, status, newPassword: !!password || undefined, reset2fa, signOut });
  res.json({ ok: true });
});
superRouter.delete("/admins/:id", async (req, res) => {
  // Not yourself, so at least the owner doing the removing always remains.
  if (req.params.id === req.super!.id) return void res.status(400).json({ error: "You can't remove your own login" });
  const [gone] = await q<{ username: string }>(`DELETE FROM public."SuperAdmin" WHERE id = $1 RETURNING username`, req.params.id);
  if (!gone) return void res.status(404).json({ error: "Admin not found" });
  await platformDb().$executeRawUnsafe(`UPDATE public."Session" SET "revokedAt" = now() WHERE kind = 'SUPER' AND "userId" = $1 AND "revokedAt" IS NULL`, req.params.id);
  await platformDb().$executeRawUnsafe(`DELETE FROM public."UserTotp" WHERE scope = 'super' AND "userId" = $1`, req.params.id);
  dropAuthCache();
  await platformAudit(req.super!.name, "admin.remove", null, { username: gone.username });
  res.status(204).send();
});

/* Messages schools sent with "Contact support" */
superRouter.get("/support", async (_req, res) => void res.json(await q(`SELECT * FROM public."SupportRequest" ORDER BY (status = 'OPEN') DESC, "createdAt" DESC LIMIT 500`)));
// Mark done / reopen, and a private note. Only what is sent changes.
superRouter.patch("/support/:id", async (req, res) => {
  const { status, note } = (req.body ?? {}) as { status?: unknown; note?: unknown };
  if (status !== undefined && status !== "OPEN" && status !== "DONE") return void res.status(400).json({ error: "status: OPEN or DONE" });
  if (note !== undefined && (typeof note !== "string" || note.length > 1000)) return void res.status(400).json({ error: "Note: 1000 characters at most" });
  if (status === undefined && note === undefined) return void res.status(400).json({ error: "Nothing to change" });
  const n = await platformDb().$executeRawUnsafe(
    `UPDATE public."SupportRequest" SET status = coalesce($2, status), note = CASE WHEN $4 THEN $3 ELSE note END,
       "handledBy" = CASE WHEN $2 = 'DONE' THEN $5 WHEN $2 = 'OPEN' THEN NULL ELSE "handledBy" END,
       "handledAt" = CASE WHEN $2 = 'DONE' THEN now() WHEN $2 = 'OPEN' THEN NULL ELSE "handledAt" END WHERE id = $1`,
    req.params.id, status ?? null, typeof note === "string" ? note.trim() || null : null, note !== undefined, req.super!.name);
  if (!n) return void res.status(404).json({ error: "Message not found" });
  res.json({ ok: true });
});
superRouter.delete("/support/:id", async (req, res) => {
  const n = await platformDb().$executeRawUnsafe(`DELETE FROM public."SupportRequest" WHERE id = $1`, req.params.id);
  if (!n) return void res.status(404).json({ error: "Message not found" });
  await platformAudit(req.super!.name, "support.delete", null, { id: req.params.id });
  res.status(204).send();
});

/* Announcements shown as a banner inside schools */
superRouter.get("/announcements", async (_req, res) => void res.json(await q(`SELECT * FROM public."Announcement" ORDER BY "createdAt" DESC LIMIT 100`)));
superRouter.post("/announcements", async (req, res) => {
  const { message, level, audience, schools, startsOn, endsOn } = (req.body ?? {}) as { message?: string; level?: string; audience?: string; schools?: string[]; startsOn?: string; endsOn?: string };
  const text = String(message ?? "").trim();
  if (text.length < 3 || text.length > 500) return void res.status(400).json({ error: "Message: 3-500 characters" });
  const date = (d?: string) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null);
  if (schools !== undefined && !Array.isArray(schools)) return void res.status(400).json({ error: "schools: a list of school codes" });
  const ids: string[] = [];
  for (const code of schools ?? []) {
    const s = await getSchool(String(code));
    if (!s) return void res.status(400).json({ error: `School not found: ${code}` });
    ids.push(s.id);
  }
  await platformDb().$executeRawUnsafe(
    `INSERT INTO public."Announcement"(id, message, level, "schoolIds", "startsOn", "endsOn", "createdBy", audience) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    randomUUID(), text, level === "WARNING" ? "WARNING" : "INFO", ids, date(startsOn), date(endsOn), req.super!.name, audience === "ADMIN" ? "ADMIN" : "ALL",
  );
  dropAuthCache();
  await platformAudit(req.super!.name, "announcement.add", null, { text: text.slice(0, 80), schools });
  res.status(201).json({ ok: true });
});
superRouter.delete("/announcements/:id", async (req, res) => {
  await platformDb().$executeRawUnsafe(`DELETE FROM public."Announcement" WHERE id = $1`, req.params.id);
  dropAuthCache();
  await platformAudit(req.super!.name, "announcement.remove", null, { id: req.params.id });
  res.status(204).send();
});

/* Everything about how the software is used: modules, schools, roles, records */
superRouter.get("/insights", async (req, res) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  res.json(await insights(days));
});

/* Charts: new students per month (12 months) and people who signed in per day (14 days) */
superRouter.get("/stats", async (_req, res) => {
  const now = today();
  const [y, m] = now.split("-").map(Number);
  const months = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(y, m - 12 + i, 1)).toISOString().slice(0, 7));
  const days = Array.from({ length: 14 }, (_, i) => new Date(Date.parse(`${now}T00:00:00Z`) - (13 - i) * 86_400_000).toISOString().slice(0, 10));
  const students = new Map<string, number>();
  let before = 0;
  const all = await listSchools();
  for (const s of all) {
    const rows = await q<{ m: string; n: number }>(`select to_char(("createdAt" at time zone 'UTC') at time zone 'Asia/Kolkata', 'YYYY-MM') m, count(*)::int n from ${schemaOf(s.code)}."Student" group by 1`);
    for (const r of rows) {
      if (r.m < months[0]) before += r.n;
      else students.set(r.m, (students.get(r.m) ?? 0) + r.n);
    }
  }
  const logins = await q<{ d: string; n: number }>(
    `select to_char("createdAt" at time zone 'Asia/Kolkata', 'YYYY-MM-DD') d, count(distinct "userId")::int n from public."Session" where kind = 'TENANT' and "impersonatedBy" is null and "createdAt" > now() - interval '15 days' group by 1`,
  );
  let total = before;
  res.json({
    students: months.map((label) => ({ label, value: (total += students.get(label) ?? 0) })),
    logins: days.map((label) => ({ label, value: logins.find((l) => l.d === label)?.n ?? 0 })),
    expiring: all.filter((s) => s.expiresOn && (expired(s) || Date.parse(s.expiresOn) - Date.parse(now) <= 30 * 86_400_000)).map((s) => ({ code: s.code, name: s.name, expiresOn: s.expiresOn, expired: expired(s) })),
  });
});

/* Two-step login for the platform admin */
superRouter.post("/2fa/setup", async (req, res) => {
  if ((await totpOf("super", req.super!.id))?.enabled) return void res.status(409).json({ error: "Two-step login is already on" });
  const secret = newTotpSecret();
  await saveTotp("super", req.super!.id, secret);
  const otpauth = otpauthUrl(req.super!.name, secret);
  res.json({ secret, otpauth, qr: await QRCode.toDataURL(otpauth, { margin: 1, width: 300 }) });
});
superRouter.post("/2fa/enable", async (req, res) => {
  const t = await totpOf("super", req.super!.id);
  if (!t || limited(`totp:super:${req.super!.id}`, 6, 10 * 60_000) || !verifyTotp(t.secret, String(req.body?.code ?? ""))) return void res.status(400).json({ error: "That code is wrong or expired" });
  await enableTotp("super", req.super!.id);
  res.json({ ok: true });
});
superRouter.post("/2fa/disable", async (req, res) => {
  const [s] = await q<Sup>(`SELECT id, username, "passwordHash", status FROM public."SuperAdmin" WHERE id = $1`, req.super!.id);
  if (!s || !(await bcrypt.compare(String(req.body?.password ?? ""), s.passwordHash))) return void res.status(400).json({ error: "Password is wrong" });
  await removeTotp("super", s.id);
  res.json({ ok: true });
});
superRouter.post("/password", async (req, res) => {
  const { currentPassword, newPassword } = (req.body ?? {}) as { currentPassword?: string; newPassword?: string };
  const [s] = await q<Sup>(`SELECT id, username, "passwordHash", status FROM public."SuperAdmin" WHERE id = $1`, req.super!.id);
  if (!s || !(await bcrypt.compare(String(currentPassword ?? ""), s.passwordHash))) return void res.status(400).json({ error: "Current password is wrong" });
  if (!strongPassword(String(newPassword ?? ""), 12)) return void res.status(400).json({ error: `${PASSWORD_RULE} (platform admins: at least 12 characters)` });
  await platformDb().$executeRawUnsafe(`UPDATE public."SuperAdmin" SET "passwordHash" = $1 WHERE id = $2`, await bcrypt.hash(String(newPassword), 10), s.id);
  await platformDb().$executeRawUnsafe(`UPDATE public."Session" SET "revokedAt" = now() WHERE kind = 'SUPER' AND "userId" = $1 AND id <> $2 AND "revokedAt" IS NULL`, s.id, req.super!.sid);
  res.json({ ok: true });
});

/** Creates the first platform admin from SUPER_ADMIN_USERNAME / SUPER_ADMIN_PASSWORD when there is none. Never overwrites an existing one. */
export async function ensureSuperAdmin() {
  const [{ n }] = await q<{ n: bigint }>(`SELECT count(*) n FROM public."SuperAdmin"`);
  if (n > 0n) return;
  const pw = process.env.SUPER_ADMIN_PASSWORD ?? "";
  if (!strongPassword(pw, 12)) {
    console.warn("No platform admin yet: set SUPER_ADMIN_PASSWORD (12+ characters, letters and digits) and restart to create one.");
    return;
  }
  const username = process.env.SUPER_ADMIN_USERNAME ?? "superadmin";
  await platformDb().$executeRawUnsafe(`INSERT INTO public."SuperAdmin"(id, username, "passwordHash") VALUES ($1,$2,$3)`, randomUUID(), username, await bcrypt.hash(pw, 10));
  console.log(`Platform admin "${username}" created.`);
}
