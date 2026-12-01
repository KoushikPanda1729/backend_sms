import { platformDb } from "./registry";
import { cached } from "./auth-core";
import { today } from "./schools";

export type Announcement = { id: string; message: string; level: "INFO" | "WARNING" };

/** Platform announcements a login should see today: sent to every school or to this one, within their dates; some for admins only. */
export const activeAnnouncements = async (schoolId: string, role: string) =>
  (await cached(`ann:${schoolId}`, 10_000, () =>
    platformDb().$queryRawUnsafe<(Announcement & { audience: string })[]>(
      `SELECT id, message, level, audience FROM public."Announcement"
       WHERE (cardinality("schoolIds") = 0 OR $1 = ANY("schoolIds")) AND ("startsOn" IS NULL OR "startsOn" <= $2) AND ("endsOn" IS NULL OR "endsOn" >= $2)
       ORDER BY "createdAt" DESC LIMIT 20`,
      schoolId, today(),
    ),
  ))
    .filter((a) => a.audience !== "ADMIN" || role === "ADMIN")
    .slice(0, 5)
    .map(({ audience: _a, ...a }) => a);
