import { NextFunction, Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { cached } from "../lib/auth-core";
import { allowed, moduleOf, normPrefix, parentOf, type Role } from "../lib/policy";

// Parents may only READ, and only their own child's records. Everything else is shared reference data. Enforced first.
const OWN = ["marks", "fee-records", "attendance", "results"]; // forced to ?studentId=<own child>
const SHARED = ["sections", "subjects", "homework", "notices", "exam-setups", "exam-routine", "teacher-allocations", "timetable", "periods", "exam-grades", "classes", "academic-calendar"];

const deny = (res: Response, msg = "Not allowed for this login") => void res.status(403).json({ error: msg });

/** Parent logins: an explicit allowlist, checked before anything else, on the lower-cased path. */
function parentOk(req: Request): boolean {
  const sid = req.auth!.studentId;
  if (sid && req.method === "POST" && decodeURIComponentSafe(req.path).toLowerCase().replace(/\/+$/, "") === "/users/me/password") return true; // their own password
  if (!sid || req.method !== "GET") return false;
  const parts = decodeURIComponentSafe(req.path).toLowerCase().split("/").filter(Boolean);
  const [head, ...rest] = parts;
  if (head === "students" && parts.length === 2 && parts[1] === sid.toLowerCase()) return true;
  if (SHARED.includes(head)) return true;
  if (OWN.includes(head) && rest.length === 0) {
    req.query.studentId = sid;
    delete req.query.withPhoto;
    return true;
  }
  return false;
}
function decodeURIComponentSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Modules a school's admin has switched off for each role (cached 10 s; dropped when changed). */
export const roleOff = (code: string) =>
  cached(`rp:${code}`, 10_000, async () => {
    const rows = await prisma.rolePermission.findMany({ where: { enabled: false } });
    const off = new Map<string, Set<string>>();
    for (const r of rows) (off.get(r.role) ?? off.set(r.role, new Set()).get(r.role)!).add(r.module);
    return off;
  });

export async function accessGate(req: Request, res: Response, next: NextFunction) {
  const role = req.auth!.role as Role;
  // A login whose password the school chose may do one thing only: choose its own.
  if (req.auth!.mustChangePassword) {
    const path = decodeURIComponentSafe(req.path).toLowerCase().replace(/\/+$/, "");
    const ok = (req.method === "GET" && path === "/users/me") || (req.method === "POST" && path === "/users/me/password");
    if (!ok) return void res.status(403).json({ error: "Please choose your own password first.", code: "PASSWORD_CHANGE_REQUIRED" });
    return next();
  }
  const prefix = normPrefix(req.path);

  if (role === "PARENT" && !parentOk(req)) return deny(res, "Not allowed for a parent login");

  const mod = moduleOf(prefix);
  if (mod) {
    if (!req.school!.modules.includes(mod)) return deny(res, "This feature is not enabled for your school");
    const off = role !== "ADMIN" ? (await roleOff(req.school!.code)).get(role) : undefined; // keys may be the sub-module or its whole module
    if (off && (off.has(mod) || off.has(parentOf(mod) ?? ""))) return deny(res, "Your school has turned this feature off for your login");
  }
  if (role !== "PARENT" && !allowed(role, req.method, prefix)) return deny(res);

  // The plan's student limit: a new admission is refused once the school already has that many active students.
  const limit = req.school!.studentLimit;
  if (limit && prefix === "students" && req.method === "POST" && req.path.split("/").filter(Boolean).length === 1) {
    if ((await prisma.student.count({ where: { status: "ACTIVE" } })) >= limit) return deny(res, `Your plan allows ${limit} students. Please contact support to add more.`);
  }
  next();
}
