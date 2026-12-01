import { NextFunction, Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { normPrefix } from "../lib/policy";
import { runAsSchool, schoolRef } from "../lib/tenant";

/** Paths whose every change is recorded (besides every DELETE anywhere): users, permissions, settings and money. */
const AUDITED = new Set([
  "users", "roles", "school-settings", "format-templates", "device-admin", "staff",
  "fee-heads", "fee-records", "additional-fees", "monthly-discounts",
  "accounts", "day-book", "ledger-entries", "income-expenditure", "invoices", "vendors", "inventory",
]);
const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const SECRET = /pass|token|secret|totp|hash/i;

/**
 * Adds a row to the school's own audit trail for every successful delete and every change to users, permissions,
 * settings and money: who, what, when, and "impersonatedBy" when a platform admin entered as the school's admin.
 * Only the names of the fields sent are kept, never their values, so passwords can't end up in the log.
 */
export function audit(req: Request, res: Response, next: NextFunction) {
  if (!WRITE.has(req.method)) return next();
  const { auth, school } = req;
  const path = req.originalUrl.split("?")[0];
  const prefix = normPrefix(req.path);
  res.on("finish", () => {
    if (res.statusCode >= 400 || !auth || !school) return;
    if (req.method !== "DELETE" && !AUDITED.has(prefix)) return;
    const keys = req.body && typeof req.body === "object" ? Object.keys(req.body).filter((k) => !SECRET.test(k)).slice(0, 30) : [];
    // The 'finish' event may not run inside the request's school context, so it is entered again explicitly.
    void runAsSchool(schoolRef(school.code), async () => {
      const u = await prisma.user.findUnique({ where: { id: auth.userId }, select: { username: true } });
      await prisma.auditLog.create({
        data: { userId: auth.userId, username: u?.username ?? auth.userId, role: auth.role, impersonatedBy: auth.impersonatedBy ?? null, method: req.method, path: path.slice(0, 300), status: res.statusCode, detail: { fields: keys } },
      });
    }).catch((e) => console.error("audit write failed", e));
  });
  next();
}

/** Writes one audit row directly (for actions that are not a plain request, like impersonation or a role switch). */
export const auditNow = (school: string, row: { userId?: string; username: string; role?: string; impersonatedBy?: string; method?: string; path: string; status?: number; detail?: unknown }) =>
  runAsSchool(schoolRef(school), () =>
    prisma.auditLog.create({ data: { userId: row.userId ?? null, username: row.username, role: row.role ?? null, impersonatedBy: row.impersonatedBy ?? null, method: row.method ?? "POST", path: row.path, status: row.status ?? 200, detail: (row.detail ?? undefined) as never } }),
  );
