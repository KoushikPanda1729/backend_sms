import { NextFunction, Request, Response } from "express";
import { UserRole } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { cached, sessionLive, verifyTenant } from "../lib/auth-core";
import { runAsSchool, schoolRef } from "../lib/tenant";
import { expandModules } from "../lib/policy";
import { lockReason } from "../lib/schools";

export type AuthPayload = { userId: string; role: UserRole; staffId?: string | null; studentId?: string | null; sid: string; impersonatedBy?: string; mustChangePassword?: boolean };

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthPayload;
      school?: { id: string; code: string; modules: string[]; studentLimit: number | null };
    }
  }
}

/**
 * Every request after login passes through here: a valid access token, a live session, an ACTIVE school and an ACTIVE user
 * (read from the database, short cache, so a changed role or a turned-off login counts at once). Then the rest of the
 * request runs inside that school's context, which is what makes the shared `prisma` point at the right school.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return void res.status(401).json({ error: "Missing bearer token" });
  const claims = verifyTenant(header.slice(7));
  if (!claims) return void res.status(401).json({ error: "Invalid or expired token" });

  const live = await sessionLive(claims.sid);
  if (!live?.ok || live.userId !== claims.userId || !live.code || live.code !== claims.sch || !live.schoolId) return void res.status(401).json({ error: "Your session has ended. Please sign in again." });
  // The platform admin may still enter a school whose plan ran out (to help it renew), but not a suspended one.
  const locked = lockReason(live);
  if (locked && !(live.status === "ACTIVE" && live.impersonatedBy)) return void res.status(403).json({ error: locked, code: "SCHOOL_LOCKED" });

  const ref = schoolRef(live.code);
  const user = await runAsSchool(ref, () =>
    cached(`u:${live.code}:${claims.userId}`, 10_000, () => prisma.user.findUnique({ where: { id: claims.userId }, select: { status: true, role: true, mustChangePassword: true } })),
  );
  if (!user || user.status !== "ACTIVE") return void res.status(401).json({ error: "This login is turned off" });

  req.auth = { userId: claims.userId, role: user.role, staffId: claims.staffId, studentId: claims.studentId, sid: claims.sid, impersonatedBy: live.impersonatedBy ?? undefined, mustChangePassword: user.mustChangePassword };
  req.school = { id: live.schoolId, code: live.code, modules: expandModules(live.modules), studentLimit: live.studentLimit };
  runAsSchool(ref, () => next());
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || !roles.includes(req.auth.role)) {
      res.status(403).json({ error: "Forbidden for this role" });
      return;
    }
    next();
  };
}

/**
 * Admin with access to every page. A login limited to some pages (pageAccess not empty) is refused even though its role
 * is ADMIN, so it can't open User Management or WhatsApp and widen its own access. Checked against the database each time,
 * so a change takes effect at once.
 */
export async function requireFullAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.auth?.role !== "ADMIN") {
    res.status(403).json({ error: "Only an admin with full access can do this" });
    return;
  }
  const u = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { pageAccess: true, status: true } });
  if (!u || u.status !== "ACTIVE" || u.pageAccess.length > 0) {
    res.status(403).json({ error: "Only an admin with full access can do this" });
    return;
  }
  next();
}

/** Admin who may open the given sidebar section: full access, or a limited login that was given this section. */
/** `legacy` = older names of the same section (a login saved with the old name keeps its access). */
export function requireSection(section: string, ...legacy: string[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const deny = () => res.status(403).json({ error: "This login doesn't have access to this page" });
    if (req.auth?.role !== "ADMIN") return void deny();
    const u = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { pageAccess: true, status: true } });
    if (!u || u.status !== "ACTIVE" || (u.pageAccess.length > 0 && ![section, ...legacy].some((n) => u.pageAccess.includes(n)))) return void deny();
    next();
  };
}
