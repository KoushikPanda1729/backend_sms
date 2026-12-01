import type { NextFunction, Request, Response } from "express";
import { platformDb } from "./registry";
import { moduleOf, normPrefix } from "./policy";
import { today } from "./schools";

/**
 * How much each part of the software is used: per day, school, sub-module and role, the number of requests that read and
 * that change something, failures and time taken. Only counts, never what was read or written. Kept in memory and written
 * every few seconds, so it costs a request nothing (a restart can lose the last few seconds).
 */
// Paths that are always on belong to no switchable module; they are counted under the part of the app they serve.
const ALWAYS_ON: Record<string, string> = {
  students: "students.records",
  classes: "settings.structure",
  sections: "settings.structure",
  subjects: "settings.structure",
  "school-settings": "settings.school",
  "format-templates": "settings.formats",
};

type Count = { reads: number; writes: number; errors: number; ms: number };
let buffer = new Map<string, Count>();

export function trackUsage(req: Request, res: Response, next: NextFunction) {
  const prefix = normPrefix(req.path);
  const module = moduleOf(prefix) ?? ALWAYS_ON[prefix];
  // The platform admin looking around inside a school is not the school using the software.
  if (!module || req.auth!.impersonatedBy) return next();
  const school = req.school!.id;
  const role = req.auth!.role;
  const write = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  const started = Date.now();
  res.on("finish", () => {
    const key = [today(), school, module, role].join("|");
    const c = buffer.get(key) ?? { reads: 0, writes: 0, errors: 0, ms: 0 };
    if (write) c.writes++;
    else c.reads++;
    if (res.statusCode >= 500) c.errors++;
    c.ms += Date.now() - started;
    buffer.set(key, c);
  });
  next();
}

export async function flushUsage() {
  const batch = buffer;
  buffer = new Map();
  for (const [key, c] of batch) {
    const [day, school, module, role] = key.split("|");
    await platformDb()
      .$executeRawUnsafe(
        // Skips a school deleted in the meantime.
        `INSERT INTO public."Usage"(day, "schoolId", module, role, reads, writes, errors, ms)
         SELECT $1,$2,$3,$4,$5::int,$6::int,$7::int,$8::bigint WHERE EXISTS (SELECT 1 FROM public."School" WHERE id = $2)
         ON CONFLICT (day, "schoolId", module, role) DO UPDATE SET reads = "Usage".reads + excluded.reads, writes = "Usage".writes + excluded.writes,
           errors = "Usage".errors + excluded.errors, ms = "Usage".ms + excluded.ms`,
        day, school, module, role, c.reads, c.writes, c.errors, c.ms,
      )
      .catch((e) => console.error("usage write failed", e));
  }
}
export const startUsageFlush = () => void setInterval(() => void flushUsage(), 15_000).unref();
