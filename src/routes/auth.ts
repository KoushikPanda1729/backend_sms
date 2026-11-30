import { Router } from "express";
import bcrypt from "bcryptjs";
import { prisma } from "../lib/prisma";
import { requireFullAdmin, signToken } from "../middleware/auth";
import { deleteKeys, signKey } from "./uploads";

export const authRouter = Router();

authRouter.post("/login", async (req, res) => {
  const { username, password } = req.body as { username?: string; password?: string };
  if (!username || !password) return res.status(400).json({ error: "username and password required" });

  const user = await prisma.user.findUnique({ where: { username }, include: { staff: true, student: true } });
  if (!user) return res.status(401).json({ error: "Invalid credentials" });

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Invalid credentials" });
  if (user.status === "INACTIVE") return res.status(403).json({ error: "This login is turned off. Ask the admin to turn it on." });

  await prisma.user.update({ where: { id: user.id }, data: { lastLogin: new Date() } });

  const token = signToken({ userId: user.id, role: user.role, staffId: user.staffId, studentId: user.studentId });
  res.json({
    token,
    user: { id: user.id, username: user.username, role: user.role, staff: user.staff, student: user.student },
  });
});

authRouter.post("/register", async (req, res) => {
  const { username, password, role, staffId, studentId, admissionNo, staffPhone } = req.body as {
    username?: string;
    password?: string;
    role?: "ADMIN" | "ACCOUNTANT" | "TEACHER" | "RECEPTIONIST" | "PARENT";
    staffId?: string;
    studentId?: string;
    admissionNo?: string;
    staffPhone?: string;
  };
  if (!username || !password || !role) return res.status(400).json({ error: "username, password and role required" });
  // Open self-registration is only for the mobile apps (teachers and parents). Logins with wider access — admin,
  // accountant, receptionist — are given by an admin from User Management (POST /users).
  if (role !== "TEACHER" && role !== "PARENT") return res.status(403).json({ error: "This login can only be created by an admin from User Management" });

  const existing = await prisma.user.findUnique({ where: { username } });
  if (existing) return res.status(409).json({ error: "Username already taken" });

  // Mobile self-registration resolves to an existing enrollment by admission no. / staff phone,
  // since a parent/teacher login must be linked to a record the school already created.
  let resolvedStudentId = studentId ?? null;
  let resolvedStaffId = staffId ?? null;

  if (role === "PARENT" && !resolvedStudentId && admissionNo) {
    const student = await prisma.student.findUnique({ where: { admissionNo }, include: { guardianUser: true } });
    if (!student) return res.status(404).json({ error: "No student found with that admission number" });
    if (student.guardianUser) return res.status(409).json({ error: "This student already has a parent login" });
    resolvedStudentId = student.id;
  }

  if (role !== "PARENT" && !resolvedStaffId && staffPhone) {
    const staff = await prisma.staff.findFirst({ where: { phone: staffPhone }, include: { user: true } });
    if (!staff) return res.status(404).json({ error: "No staff found with that phone number" });
    if (staff.user) return res.status(409).json({ error: "This staff member already has a login" });
    resolvedStaffId = staff.id;
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const user = await prisma.user.create({
    data: { username, passwordHash, role, staffId: resolvedStaffId, studentId: resolvedStudentId },
  });

  const token = signToken({ userId: user.id, role: user.role, staffId: user.staffId, studentId: user.studentId });
  res.status(201).json({ token, user: { id: user.id, username: user.username, role: user.role } });
});

export const usersRouter = Router();

async function meView(id: string) {
  const u = await prisma.user.findUnique({ where: { id }, include: { staff: true } });
  if (!u) return null;
  return {
    username: u.username,
    role: u.role,
    lastLogin: u.lastLogin,
    displayName: u.displayName ?? u.staff?.name ?? u.username,
    pageAccess: u.pageAccess, // sidebar sections this login may open; empty = every page
    avatarUrl: u.avatarKey ? await signKey(u.avatarKey) : null,
  };
}

usersRouter.get("/me", async (req, res) => {
  const me = await meView(req.auth!.userId);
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
  res.json(await meView(req.auth!.userId));
});

usersRouter.post("/me/password", async (req, res) => {
  const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };
  if (!currentPassword || !newPassword || newPassword.length < 8)
    return res.status(400).json({ error: "New password must be at least 8 characters" });
  const u = await prisma.user.findUnique({ where: { id: req.auth!.userId } });
  if (!u || !(await bcrypt.compare(currentPassword, u.passwordHash)))
    return res.status(400).json({ error: "Current password is wrong" });
  await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(newPassword, 10) } });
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

// Admin gives an employee their own login with admin access (every page): body { staffId, username, password, status? }.
usersRouter.post("/", adminOnly, async (req, res) => {
  const { staffId, username, password, status } = req.body as { staffId?: string; username?: string; password?: string; status?: string };
  const pageAccess = readPageAccess(req.body?.pageAccess) ?? [];
  if (!Array.isArray(pageAccess)) return res.status(400).json({ error: pageAccess.error });
  const name = username?.trim() ?? "";
  if (!staffId) return res.status(400).json({ error: "staffId: Pick the employee" });
  if (!/^\S{3,40}$/.test(name)) return res.status(400).json({ error: "username: 3-40 characters, no spaces" });
  if (!password || password.length < 8) return res.status(400).json({ error: "password: At least 8 characters" });
  const staff = await prisma.staff.findUnique({ where: { id: staffId }, include: { user: true } });
  if (!staff) return res.status(404).json({ error: "staffId: Employee not found" });
  if (staff.user) return res.status(409).json({ error: `${staff.name} already has a login (${staff.user.username})` });
  if (await prisma.user.findUnique({ where: { username: name } })) return res.status(409).json({ error: "username: Already taken" });
  const row = await prisma.user.create({
    data: { username: name, passwordHash: await bcrypt.hash(password, 10), role: "ADMIN", staffId, pageAccess, status: status === "INACTIVE" ? "INACTIVE" : "ACTIVE" },
    include: userInclude,
  });
  res.status(201).json(await userView(row));
});

usersRouter.get("/", adminOnly, async (_req, res) => {
  const rows = await prisma.user.findMany({
    include: { staff: { select: { id: true, name: true, photoKey: true } }, student: true },
    orderBy: { createdAt: "desc" },
  });
  res.json(
    await Promise.all(
      rows.map(async ({ passwordHash, ...rest }) => {
        const key = rest.avatarKey ?? rest.staff?.photoKey;
        return { ...rest, avatarUrl: key ? await signKey(key) : null };
      }),
    ),
  );
});

usersRouter.put("/:id", adminOnly, async (req, res) => {
  const { username, role, status, displayName, password } = req.body as {
    username?: string;
    role?: "ADMIN" | "ACCOUNTANT" | "TEACHER" | "RECEPTIONIST" | "PARENT";
    status?: "ACTIVE" | "INACTIVE";
    displayName?: string | null;
    password?: string;
  };
  const self = req.params.id === req.auth!.userId;
  const pageAccess = readPageAccess(req.body?.pageAccess);
  if (pageAccess && !Array.isArray(pageAccess)) return res.status(400).json({ error: pageAccess.error });
  if (self && pageAccess && pageAccess.length > 0) return res.status(400).json({ error: "You can't limit your own access" });
  if (self && status === "INACTIVE") return res.status(400).json({ error: "You can't turn off your own login" });
  if (self && role && role !== "ADMIN") return res.status(400).json({ error: "You can't remove your own admin access" });
  if (username !== undefined && !/^\S{3,40}$/.test(username.trim())) return res.status(400).json({ error: "username: 3-40 characters, no spaces" });
  if (password && password.length < 8) return res.status(400).json({ error: "password: At least 8 characters" });
  if (username !== undefined) {
    const other = await prisma.user.findUnique({ where: { username: username.trim() } });
    if (other && other.id !== req.params.id) return res.status(409).json({ error: "username: Already taken" });
  }
  const data = {
    username: username?.trim(),
    role,
    status,
    displayName: displayName === undefined ? undefined : displayName?.trim() || null,
    pageAccess,
    passwordHash: password ? await bcrypt.hash(password, 10) : undefined,
  };
  const row = await prisma.user.update({ where: { id: req.params.id }, data, include: userInclude });
  res.json(await userView(row));
});

usersRouter.delete("/:id", adminOnly, async (req, res) => {
  if (req.params.id === req.auth!.userId) return res.status(400).json({ error: "You can't delete your own login" });
  await prisma.user.delete({ where: { id: req.params.id } });
  res.status(204).send();
});
