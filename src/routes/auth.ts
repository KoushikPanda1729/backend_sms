import { randomUUID } from "crypto";
import { Router, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { prisma } from "../lib/prisma";
import { platformDb } from "../lib/registry";
import { requireAuth, requireFullAdmin } from "../middleware/auth";
import { deleteKeys, signKey } from "./uploads";
import { runAsSchool, schoolRef } from "../lib/tenant";
import { getSchool, getSchoolById, lockReason } from "../lib/schools";
import { activeAnnouncements } from "../lib/platform";
import { superLogin } from "./super";
import { claimUsername, releaseUsername, renameUsername } from "../lib/directory";
import { createLogins, previewLogins } from "../lib/bulk-logins";
import { ROLES, disabledPages, expandModules, type Role } from "../lib/policy";
import { roleOff } from "../middleware/access";
import {
  ACCESS_SECONDS, PASSWORD_RULE, clearRefreshCookie, clientIp, createSession, dropAuthCache, enableTotp, isMobile, limited, newTotpSecret, otpauthUrl, readCookie, removeTotp,
  revokeSession, revokeUserSessions, rotateSession, saveTotp, setRefreshCookie, signTenant, strongPassword, totpOf, verifyTotp,
} from "../lib/auth-core";

export const authRouter = Router();

// A made-up hash to compare against when the username doesn't exist, so a wrong user takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);
const BAD = "Invalid credentials";
const REFRESH_COOKIE = "refresh";

type LoginUser = { id: string; username: string; role: string; staffId: string | null; studentId: string | null; staff: unknown; student: unknown; mustChangePassword: boolean };

/** Starts a session for a user: access token in the body, refresh token in an httpOnly cookie (or in the body for the mobile app). */
/** `noRefresh`: for a platform admin's school tab, which gets no refresh token at all (and must not replace the school cookie). */
async function issue(req: Request, res: Response, school: { id: string; code: string; name: string }, user: LoginUser, impersonatedBy?: string, noRefresh = false) {
  const s = await createSession({ kind: "TENANT", schoolId: school.id, userId: user.id, ip: clientIp(req), userAgent: req.headers["user-agent"], impersonatedBy });
  const token = signTenant({ userId: user.id, role: user.role, staffId: user.staffId, studentId: user.studentId, sid: s.sid, sch: school.code, imp: impersonatedBy });
  const body: Record<string, unknown> = {
    token,
    expiresIn: ACCESS_SECONDS,
    user: { id: user.id, username: user.username, role: user.role, staff: user.staff, student: user.student, mustChangePassword: user.mustChangePassword },
    school: { code: school.code, name: school.name },
  };
  if (noRefresh) return body;
  if (isMobile(req)) body.refreshToken = s.refresh;
  else setRefreshCookie(res, REFRESH_COOKIE, "/auth", s.refresh);
  return body;
}
export { issue as issueTenantSession };

type DirRow = { schoolId: string; userId: string; code: string; name: string; status: string; expiresOn: string | null };

authRouter.post("/login", async (req, res) => {
  const { username, password, totp } = (req.body ?? {}) as { username?: string; password?: string; totp?: string };
  if (typeof username !== "string" || typeof password !== "string" || !username || !password || username.length > 100 || password.length > 200)
    return void res.status(400).json({ error: "username and password required" });
  const name = username.trim().toLowerCase();
  if (limited(`login:ip:${clientIp(req)}`, 30, 10 * 60_000) || limited(`login:user:${name}`, 8, 10 * 60_000))
    return void res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });

  const [dir] = await platformDb().$queryRawUnsafe<DirRow[]>(
    `SELECT d."schoolId", d."userId", sc.code, sc.name, sc.status, sc."expiresOn" FROM public."UserDirectory" d JOIN public."School" sc ON sc.id = d."schoolId" WHERE lower(d.username) = $1`,
    name,
  );
  if (!dir) {
    // Not a school login: it may be a platform admin signing in through the same form.
    if (await superLogin(req, res, { username, password, totp })) return;
    await bcrypt.compare(password, DUMMY_HASH);
    return void res.status(401).json({ error: BAD });
  }
  const user = await runAsSchool(schoolRef(dir.code), () => prisma.user.findUnique({ where: { id: dir.userId }, include: { staff: true, student: true } }));
  if (!user) {
    await bcrypt.compare(password, DUMMY_HASH);
    return void res.status(401).json({ error: BAD });
  }
  if (!(await bcrypt.compare(password, user.passwordHash))) return void res.status(401).json({ error: BAD });
  if (user.status === "INACTIVE") return void res.status(403).json({ error: "This login is turned off. Ask the admin to turn it on." });

  const t = await totpOf(dir.schoolId, user.id);
  if (t?.enabled) {
    if (!totp) return void res.status(401).json({ error: "Enter the 6-digit code from your authenticator app", totpRequired: true });
    if (limited(`totp:${user.id}`, 6, 10 * 60_000) || !verifyTotp(t.secret, String(totp))) return void res.status(401).json({ error: "That code is wrong or expired", totpRequired: true });
  }

  await runAsSchool(schoolRef(dir.code), () => prisma.user.update({ where: { id: user.id }, data: { lastLogin: new Date() } }));
  const body = await issue(req, res, { id: dir.schoolId, code: dir.code, name: dir.name }, user);
  // A suspended or expired school's people can sign in, but only to a locked app (requireAuth serves them nothing).
  const locked = lockReason(dir);
  if (locked) {
    const sc = await getSchoolById(dir.schoolId);
    Object.assign(body, {
      locked,
      school: { code: dir.code, name: dir.name, address: sc?.address ?? null, logo: sc?.logo ?? null },
      menu: { disabledPages: disabledPages(expandModules(sc?.modules)), pageAccess: user.pageAccess }, // to draw the usual menu, locked
    });
  }
  res.json(body);
});

// Gives a new access token and a new refresh token. The refresh token comes from the cookie (browser) or the body (mobile).
authRouter.post("/refresh", async (req, res) => {
  const token = isMobile(req) ? String(req.body?.refreshToken ?? "") : readCookie(req, REFRESH_COOKIE) ?? "";
  if (limited(`refresh:ip:${clientIp(req)}`, 120, 10 * 60_000)) return void res.status(429).json({ error: "Too many requests" });
  const r = token ? await rotateSession(token, "TENANT") : null;
  if (!r || r === "reuse" || !r.session.schoolId) {
    clearRefreshCookie(res, REFRESH_COOKIE, "/auth");
    return void res.status(401).json({ error: r === "reuse" ? "This session was used twice and has been closed. Please sign in again." : "Please sign in again." });
  }
  const school = await getSchoolById(r.session.schoolId);
  if (!school) return void res.status(401).json({ error: "Please sign in again." }); // a locked school keeps its sign-in: data is refused elsewhere
  const user = await runAsSchool(schoolRef(school.code), () => prisma.user.findUnique({ where: { id: r.session.userId }, include: { staff: true, student: true } }));
  if (!user || user.status !== "ACTIVE") {
    await revokeSession(r.session.id);
    return void res.status(401).json({ error: "Please sign in again." });
  }
  const access = signTenant({ userId: user.id, role: user.role, staffId: user.staffId, studentId: user.studentId, sid: r.session.id, sch: school.code, imp: r.session.impersonatedBy ?? undefined });
  const body: Record<string, unknown> = { token: access, expiresIn: ACCESS_SECONDS, user: { id: user.id, username: user.username, role: user.role, staff: user.staff, student: user.student, mustChangePassword: user.mustChangePassword }, school: { code: school.code, name: school.name } };
  if (r.refresh) {
    if (isMobile(req)) body.refreshToken = r.refresh;
    else setRefreshCookie(res, REFRESH_COOKIE, "/auth", r.refresh);
  }
  res.json(body);
});

authRouter.post("/logout", async (req, res) => {
  const token = isMobile(req) ? String(req.body?.refreshToken ?? "") : readCookie(req, REFRESH_COOKIE) ?? "";
  const sid = token.split(".")[0];
  if (sid) await revokeSession(sid);
  clearRefreshCookie(res, REFRESH_COOKIE, "/auth");
  res.json({ ok: true });
});

// Open self-registration is only for the mobile apps (teachers and parents) and needs the school's code. Logins with wider
// access — admin, accountant, receptionist — are given by an admin from User Management (POST /users).
authRouter.post("/register", async (req, res) => {
  // Closed by default: the school creates every login (User Management > Create logins) and people only choose their own password.
  // Self-registration by admission number lets anyone who knows or guesses a number take over a parent's login.
  if (process.env.ALLOW_SELF_REGISTER !== "true") return void res.status(403).json({ error: "Logins are created by your school. Ask the school office for your username and password." });
  const b = (req.body ?? {}) as Record<string, string | undefined>;
  // The school's code is part of registering. An older app that doesn't send it can be pointed at one school with
  // DEFAULT_REGISTER_SCHOOL in .env (opt-in, unset by default; there is no default school otherwise).
  const code = b.school ?? process.env.DEFAULT_REGISTER_SCHOOL;
  const { username, password, role, staffId, studentId, admissionNo, staffPhone } = b;
  if (limited(`register:ip:${clientIp(req)}`, 10, 60 * 60_000)) return void res.status(429).json({ error: "Too many attempts. Please try again later." });
  if (!code || !username || !password || !role) return void res.status(400).json({ error: "school, username, password and role required" });
  if (role !== "TEACHER" && role !== "PARENT") return void res.status(403).json({ error: "This login can only be created by an admin from User Management" });
  if (!/^\S{3,40}$/.test(username.trim())) return void res.status(400).json({ error: "username: 3-40 characters, no spaces" });
  if (!strongPassword(password)) return void res.status(400).json({ error: PASSWORD_RULE });
  const school = /^[a-z][a-z0-9]{1,19}$/.test(code) ? await getSchool(code) : null;
  if (!school || school.status !== "ACTIVE") return void res.status(404).json({ error: "School not found" });

  const out = await runAsSchool(schoolRef(school.code), async () => {
    // Mobile self-registration resolves to an existing enrollment by admission no. / staff phone, since a parent/teacher
    // login must be linked to a record the school already created.
    let resolvedStudentId = studentId ?? null;
    let resolvedStaffId = staffId ?? null;
    if (role === "PARENT" && !resolvedStudentId && admissionNo) {
      const student = await prisma.student.findUnique({ where: { admissionNo }, include: { guardianUser: true } });
      if (!student) return { status: 404, error: "No student found with that admission number" };
      if (student.guardianUser) return { status: 409, error: "This student already has a parent login" };
      resolvedStudentId = student.id;
    }
    if (role !== "PARENT" && !resolvedStaffId && staffPhone) {
      const staff = await prisma.staff.findFirst({ where: { phone: staffPhone }, include: { user: true } });
      if (!staff) return { status: 404, error: "No staff found with that phone number" };
      if (staff.user) return { status: 409, error: "This staff member already has a login" };
      resolvedStaffId = staff.id;
    }
    if (role === "PARENT" && !resolvedStudentId) return { status: 400, error: "admissionNo required" };
    if (role !== "PARENT" && !resolvedStaffId) return { status: 400, error: "staffPhone required" };
    const id = randomUUID();
    if (!(await claimUsername(school.id, id, username.trim()))) return { status: 409, error: "Username already taken" };
    try {
      const user = await prisma.user.create({
        data: { id, username: username.trim(), passwordHash: await bcrypt.hash(password, 10), role: role as Role, staffId: resolvedStaffId, studentId: resolvedStudentId },
        include: { staff: true, student: true },
      });
      return { status: 201, user };
    } catch (e) {
      await releaseUsername(school.id, id);
      throw e;
    }
  });
  if ("error" in out) return void res.status(out.status).json({ error: out.error });
  res.status(201).json(await issue(req, res, school, out.user));
});

// What the login page shows for a school (name, address, pictures). Public: nothing here is private.
authRouter.get("/branding", async (req, res) => {
  const code = String(req.query.school ?? "");
  if (limited(`branding:ip:${clientIp(req)}`, 120, 10 * 60_000)) return void res.status(429).json({ error: "Too many requests" });
  const s = /^[a-z][a-z0-9]{1,19}$/.test(code) ? await getSchool(code) : null;
  if (!s) return void res.status(404).json({ error: "School not found" });
  res.json({ code: s.code, name: s.name, address: s.address, logo: s.logo, loginImage: s.loginImage });
});

/* ───────────── Two-step login for the signed-in user ───────────── */

authRouter.post("/2fa/setup", requireAuth, async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: req.auth!.userId }, select: { username: true } });
  if ((await totpOf(req.school!.id, req.auth!.userId))?.enabled) return void res.status(409).json({ error: "Two-step login is already on" });
  const secret = newTotpSecret();
  await saveTotp(req.school!.id, req.auth!.userId, secret);
  res.json({ secret, otpauth: otpauthUrl(u?.username ?? "user", secret) });
});
authRouter.post("/2fa/enable", requireAuth, async (req, res) => {
  const t = await totpOf(req.school!.id, req.auth!.userId);
  if (!t) return void res.status(400).json({ error: "Start the setup first" });
  if (limited(`totp:${req.auth!.userId}`, 6, 10 * 60_000) || !verifyTotp(t.secret, String(req.body?.code ?? ""))) return void res.status(400).json({ error: "That code is wrong or expired" });
  await enableTotp(req.school!.id, req.auth!.userId);
  res.json({ ok: true });
});
authRouter.post("/2fa/disable", requireAuth, async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: req.auth!.userId } });
  if (!u || !(await bcrypt.compare(String(req.body?.password ?? ""), u.passwordHash))) return void res.status(400).json({ error: "Password is wrong" });
  await removeTotp(req.school!.id, req.auth!.userId);
  res.json({ ok: true });
});

/* ───────────── Users (User Management) ───────────── */

export const usersRouter = Router();

async function meView(id: string, req: Request) {
  const u = await prisma.user.findUnique({ where: { id }, include: { staff: true } });
  if (!u) return null;
  const school = await getSchoolById(req.school!.id);
  const profile = await prisma.schoolSettings.findFirst({ select: { schoolName: true, address: true, phone: true, email: true, registrationNo: true, establishedYear: true } });
  const [udise] = await prisma.$queryRaw<{ udiseCode: string | null }[]>`SELECT "udiseCode" FROM "SchoolSettings" WHERE "id" = 'singleton'`;
  return {
    school: school && { code: school.code, name: school.name, address: school.address, logo: school.logo, expiresOn: school.expiresOn, profile: profile && { ...profile, udiseCode: udise?.udiseCode ?? "" } },
    announcements: await activeAnnouncements(req.school!.id, u.role),
    username: u.username,
    role: u.role,
    lastLogin: u.lastLogin,
    displayName: u.displayName ?? u.staff?.name ?? u.username,
    mustChangePassword: u.mustChangePassword,
    pageAccess: u.pageAccess, // sidebar sections this login may open; empty = every page
    avatarUrl: u.avatarKey ? await signKey(u.avatarKey) : null,
    // Sidebar pages this login must not see: sub-modules the platform switched off for the school, or the school's admin for this role.
    disabledPages: disabledPages(req.school!.modules, u.role === "ADMIN" ? undefined : (await roleOff(req.school!.code)).get(u.role)),
  };
}

usersRouter.get("/me", async (req, res) => {
  const me = await meView(req.auth!.userId, req);
  if (!me) return res.status(404).json({ error: "User not found" });
  res.json(me);
});

// Body: { displayName?, avatarKey? (S3 key from /uploads, null removes the photo) }
usersRouter.put("/me", async (req, res) => {
  const { displayName, avatarKey } = req.body as { displayName?: string; avatarKey?: string | null };
  const data: { displayName?: string; avatarKey?: string | null } = {};
  if (displayName !== undefined) {
    const n = displayName.trim();
    if (n.length < 2 || n.length > 60) return res.status(400).json({ error: "Name must be 2-60 characters" });
    data.displayName = n;
  }
  if (avatarKey !== undefined) {
    if (avatarKey !== null && !avatarKey.startsWith("students/")) return res.status(400).json({ error: "Invalid photo" });
    data.avatarKey = avatarKey;
  }
  const old = await prisma.user.findUnique({ where: { id: req.auth!.userId }, select: { avatarKey: true } });
  await prisma.user.update({ where: { id: req.auth!.userId }, data });
  if (old?.avatarKey && old.avatarKey !== data.avatarKey && avatarKey !== undefined) await deleteKeys([old.avatarKey]);
  res.json(await meView(req.auth!.userId, req));
});

usersRouter.post("/me/password", async (req, res) => {
  const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };
  if (!currentPassword || !newPassword || !strongPassword(newPassword)) return res.status(400).json({ error: PASSWORD_RULE });
  const u = await prisma.user.findUnique({ where: { id: req.auth!.userId } });
  if (!u || !(await bcrypt.compare(currentPassword, u.passwordHash))) return res.status(400).json({ error: "Current password is wrong" });
  if (newPassword === currentPassword) return res.status(400).json({ error: "Choose a password different from the current one" });
  await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(newPassword, 10), mustChangePassword: false } });
  // Every other device is signed out; this one keeps working.
  await platformDb().$executeRawUnsafe(`UPDATE public."Session" SET "revokedAt" = now() WHERE "schoolId" = $1 AND "userId" = $2 AND id <> $3 AND "revokedAt" IS NULL`, req.school!.id, u.id, req.auth!.sid);
  dropAuthCache(); // the "choose your own password" lock lifts at once
  res.json({ ok: true });
});

const adminOnly = requireFullAdmin;

/** Cleans a pageAccess list from the client: section names (the sidebar titles), no duplicates. undefined = not sent. */
function readPageAccess(v: unknown): string[] | undefined | { error: string } {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim() || x.length > 60) || v.length > 40) return { error: "pageAccess: Pick the pages from the list" };
  return [...new Set(v.map((x: string) => x.trim()))];
}
const userInclude = { staff: { select: { id: true, name: true, photoKey: true, isTeaching: true } }, student: true } as const;
async function userView<U extends { passwordHash: string; avatarKey: string | null; staff: { photoKey: string | null } | null }>(u: U) {
  const { passwordHash: _hidden, ...safe } = u;
  const key = safe.avatarKey ?? safe.staff?.photoKey;
  return { ...safe, avatarUrl: key ? await signKey(key) : null };
}
const isRole = (r: unknown): r is Role => typeof r === "string" && (ROLES as string[]).includes(r);
const USERNAME = /^\S{3,40}$/;

// Admin gives someone a login: body { username, password, role?, staffId? (or studentId for a PARENT), status?, pageAccess?, displayName? }.
// Role defaults to ADMIN (what the page has always created). Only an admin with full access can do this.
usersRouter.post("/", adminOnly, async (req, res) => {
  const { staffId, studentId, username, password, status, displayName } = (req.body ?? {}) as { staffId?: string; studentId?: string; username?: string; password?: string; status?: string; displayName?: string };
  const role = req.body?.role ?? "ADMIN";
  if (!isRole(role)) return res.status(400).json({ error: "role: Pick a role from the list" });
  const pageAccess = readPageAccess(req.body?.pageAccess) ?? [];
  if (!Array.isArray(pageAccess)) return res.status(400).json({ error: pageAccess.error });
  const name = username?.trim() ?? "";
  if (!USERNAME.test(name)) return res.status(400).json({ error: "username: 3-40 characters, no spaces" });
  if (!password || !strongPassword(password)) return res.status(400).json({ error: `password: ${PASSWORD_RULE.replace("Password: ", "")}` });

  if (role === "PARENT") {
    if (!studentId) return res.status(400).json({ error: "studentId: Pick the student" });
    const st = await prisma.student.findUnique({ where: { id: studentId }, include: { guardianUser: true } });
    if (!st) return res.status(404).json({ error: "studentId: Student not found" });
    if (st.guardianUser) return res.status(409).json({ error: `${st.name} already has a parent login` });
  } else {
    if (!staffId) return res.status(400).json({ error: "staffId: Pick the employee" });
    const staff = await prisma.staff.findUnique({ where: { id: staffId }, include: { user: true } });
    if (!staff) return res.status(404).json({ error: "staffId: Employee not found" });
    if (staff.user) return res.status(409).json({ error: `${staff.name} already has a login (${staff.user.username})` });
  }

  const id = randomUUID();
  if (!(await claimUsername(req.school!.id, id, name))) return res.status(409).json({ error: "username: Already taken" });
  try {
    const row = await prisma.user.create({
      data: {
        id, username: name, passwordHash: await bcrypt.hash(password, 10), role,
        mustChangePassword: role !== "ADMIN", // the admin chose this password: staff and parents pick their own at first sign-in
        staffId: role === "PARENT" ? null : staffId, studentId: role === "PARENT" ? studentId : null,
        displayName: displayName?.trim() || null, pageAccess: role === "ADMIN" ? pageAccess : [], status: status === "INACTIVE" ? "INACTIVE" : "ACTIVE",
      },
      include: userInclude,
    });
    res.status(201).json(await userView(row));
  } catch (e) {
    await releaseUsername(req.school!.id, id);
    throw e;
  }
});

// Logins for every parent and teacher who has none: body { audience: "PARENT" | "TEACHER", dryRun?: boolean }.
// Parents: username = admission number, first password = guardian's phone. Teachers: username = phone, random first password
// (returned once, here). Everyone must choose their own password at first sign-in.
usersRouter.post("/bulk-create", adminOnly, async (req, res) => {
  const { audience, dryRun } = (req.body ?? {}) as { audience?: string; dryRun?: boolean };
  if (audience !== "PARENT" && audience !== "TEACHER") return res.status(400).json({ error: "audience: PARENT or TEACHER" });
  if (dryRun) return res.json(await previewLogins(audience));
  const r = await createLogins(audience, { id: req.school!.id, code: req.school!.code });
  dropAuthCache();
  res.json(r);
});

usersRouter.get("/", adminOnly, async (req, res) => {
  const rows = await prisma.user.findMany({
    include: { staff: { select: { id: true, name: true, photoKey: true } }, student: true },
    orderBy: { createdAt: "desc" },
  });
  const on = new Set((await platformDb().$queryRawUnsafe<{ userId: string }[]>(`SELECT "userId" FROM public."UserTotp" WHERE scope = $1 AND enabled`, req.school!.id)).map((r) => r.userId));
  res.json(
    await Promise.all(
      rows.map(async ({ passwordHash, ...rest }) => {
        const key = rest.avatarKey ?? rest.staff?.photoKey;
        return { ...rest, twoStep: on.has(rest.id), avatarUrl: key ? await signKey(key) : null };
      }),
    ),
  );
});

usersRouter.put("/:id", adminOnly, async (req, res) => {
  const { username, role, status, displayName, password } = (req.body ?? {}) as { username?: string; role?: string; status?: "ACTIVE" | "INACTIVE"; displayName?: string | null; password?: string };
  const self = req.params.id === req.auth!.userId;
  const pageAccess = readPageAccess(req.body?.pageAccess);
  if (pageAccess && !Array.isArray(pageAccess)) return res.status(400).json({ error: pageAccess.error });
  if (role !== undefined && !isRole(role)) return res.status(400).json({ error: "role: Pick a role from the list" });
  if (status !== undefined && status !== "ACTIVE" && status !== "INACTIVE") return res.status(400).json({ error: "status: ACTIVE or INACTIVE" });
  if (self && pageAccess && pageAccess.length > 0) return res.status(400).json({ error: "You can't limit your own access" });
  if (self && status === "INACTIVE") return res.status(400).json({ error: "You can't turn off your own login" });
  if (self && role && role !== "ADMIN") return res.status(400).json({ error: "You can't remove your own admin access" });
  if (self && username !== undefined) return res.status(400).json({ error: "You can't change your own username here" });
  if (username !== undefined && !USERNAME.test(username.trim())) return res.status(400).json({ error: "username: 3-40 characters, no spaces" });
  if (password && !strongPassword(password)) return res.status(400).json({ error: `password: ${PASSWORD_RULE.replace("Password: ", "")}` });
  const target = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!target) return res.status(404).json({ error: "User not found" });
  if (role === "PARENT" && target.role !== "PARENT" && !target.studentId) return res.status(400).json({ error: "A parent login must be linked to a student" });
  if (role && role !== "PARENT" && target.role === "PARENT") return res.status(400).json({ error: "A parent login can't become a staff login" });

  const newName = username?.trim();
  if (newName && newName !== target.username && !(await renameUsername(req.school!.id, target.id, newName))) return res.status(409).json({ error: "username: Already taken" });
  const data = {
    username: newName,
    role: role as Role | undefined,
    status,
    displayName: displayName === undefined ? undefined : displayName?.trim() || null,
    pageAccess: pageAccess ? (role ?? target.role) === "ADMIN" ? pageAccess : [] : undefined,
    passwordHash: password ? await bcrypt.hash(password, 10) : undefined,
    mustChangePassword: password && (role ?? target.role) !== "ADMIN" ? true : undefined, // a password set by the admin must be changed by the person
  };
  const row = await prisma.user.update({ where: { id: req.params.id }, data, include: userInclude });
  // A new role, password, turned-off login or new username signs that person out everywhere.
  if ((role && role !== target.role) || password || status === "INACTIVE" || (newName && newName !== target.username)) await revokeUserSessions(req.school!.id, target.id);
  dropAuthCache();
  res.json(await userView(row));
});

usersRouter.post("/:id/reset-2fa", adminOnly, async (req, res) => {
  const t = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!t) return res.status(404).json({ error: "User not found" });
  await removeTotp(req.school!.id, t.id);
  await revokeUserSessions(req.school!.id, t.id);
  res.json({ ok: true });
});

usersRouter.delete("/:id", adminOnly, async (req, res) => {
  if (req.params.id === req.auth!.userId) return res.status(400).json({ error: "You can't delete your own login" });
  await prisma.user.delete({ where: { id: req.params.id } });
  await releaseUsername(req.school!.id, req.params.id);
  await removeTotp(req.school!.id, req.params.id);
  await revokeUserSessions(req.school!.id, req.params.id);
  res.status(204).send();
});
