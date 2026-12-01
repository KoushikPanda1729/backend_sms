import { randomUUID } from "crypto";
import { NextFunction, Request, Response, Router } from "express";
import bcrypt from "bcryptjs";
import { platformDb } from "../lib/registry";
import {
  ACCESS_SECONDS, dropAuthCache, PASSWORD_RULE, clearRefreshCookie, clientIp, createSession, enableTotp, isMobile, limited, newTotpSecret, otpauthUrl, platformAudit, readCookie, removeTotp, revokeSession, rotateSession,
  saveTotp, sessionLive, setRefreshCookie, signSuper, strongPassword, totpOf, verifySuper, verifyTotp,
} from "../lib/auth-core";
import { SchoolError, createSchool, deleteSchool, migrateAll, overview, rename, resetAdmin, rotateDeviceKey, setModules, setStatus } from "../lib/school-admin";
import { getSchool, listSchools } from "../lib/schools";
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

type Sup = { id: string; username: string; passwordHash: string; status: string };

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
  if (sid) await revokeSession(sid);
  clearRefreshCookie(res, COOKIE, "/super");
  res.json({ ok: true });
});

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      super?: { id: string; name: string; sid: string };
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
  req.super = { id: live.userId, name: c.name, sid: c.sid };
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
    const { name, status, modules } = (req.body ?? {}) as { name?: string; status?: string; modules?: string[] };
    const id = await sid(req.params.code);
    if (!id) throw new SchoolError("School not found", 404);
    if (name !== undefined) await rename(req.params.code, name);
    if (modules !== undefined) await setModules(req.params.code, modules);
    if (status !== undefined) {
      if (status !== "ACTIVE" && status !== "SUSPENDED") throw new SchoolError("status: ACTIVE or SUSPENDED");
      await setStatus(req.params.code, status);
    }
    await platformAudit(req.super!.name, "school.update", id, { name, status, modules });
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
  // Moving from one school to another: close the school session being left (only an impersonation session of this platform admin).
  const closeSid = typeof req.body?.closeSid === "string" ? req.body.closeSid : null;
  if (closeSid) {
    await platformDb().$executeRawUnsafe(`UPDATE public."Session" SET "revokedAt" = now() WHERE id = $1 AND kind = 'TENANT' AND "impersonatedBy" = $2 AND "revokedAt" IS NULL`, closeSid, req.super!.name);
    dropAuthCache();
  }
  await platformAudit(req.super!.name, "school.impersonate", school.id, { as: admin.username });
  await auditNow(school.code, { userId: admin.id, username: `${req.super!.name} (impersonating)`, role: "ADMIN", impersonatedBy: req.super!.name, path: "/super/impersonate", detail: { as: admin.username } });
  res.json(await issueTenantSession(req, res, school, admin, req.super!.name));
});

superRouter.post("/migrate-all", async (req, res) => {
  const r = await migrateAll();
  await platformAudit(req.super!.name, "migrate-all", null, r);
  res.json(r);
});

superRouter.get("/audit", async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  res.json(await q(`SELECT id::text, at, actor, "schoolId", action, detail FROM public."AuditLog" ORDER BY id DESC LIMIT ${limit}`));
});

/* Two-step login for the platform admin */
superRouter.post("/2fa/setup", async (req, res) => {
  if ((await totpOf("super", req.super!.id))?.enabled) return void res.status(409).json({ error: "Two-step login is already on" });
  const secret = newTotpSecret();
  await saveTotp("super", req.super!.id, secret);
  res.json({ secret, otpauth: otpauthUrl(req.super!.name, secret) });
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
