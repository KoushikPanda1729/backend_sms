import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { UserRole } from "@prisma/client";
import { prisma } from "../lib/prisma";

const JWT_SECRET = process.env.JWT_SECRET ?? "dev-secret";

export type AuthPayload = { userId: string; role: UserRole; staffId?: string | null; studentId?: string | null };

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthPayload;
    }
  }
}

export function signToken(payload: AuthPayload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "7d" });
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing bearer token" });
    return;
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET) as AuthPayload;
    req.auth = payload;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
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
export function requireSection(section: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const deny = () => res.status(403).json({ error: "This login doesn't have access to this page" });
    if (req.auth?.role !== "ADMIN") return void deny();
    const u = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { pageAccess: true, status: true } });
    if (!u || u.status !== "ACTIVE" || (u.pageAccess.length > 0 && !u.pageAccess.includes(section))) return void deny();
    next();
  };
}
