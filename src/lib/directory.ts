import { platformDb } from "./registry";

/** The platform-wide username list (case-insensitive unique): which school a login name belongs to. */
const x = (sql: string, ...p: unknown[]) => platformDb().$executeRawUnsafe(sql, ...p);

/** Claims `username` for a user. False when someone (in any school) already has it, ignoring upper/lower case. */
export async function claimUsername(schoolId: string, userId: string, username: string): Promise<boolean> {
  // Platform admins share the one login form, so their names are off limits here too.
  return (await x(`INSERT INTO public."UserDirectory"(username, "schoolId", "userId") SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM public."SuperAdmin" WHERE lower(username) = lower($1)) ON CONFLICT DO NOTHING`, username, schoolId, userId)) === 1;
}
/** Changes a user's name in the directory. False when the new name is taken by someone else. */
export async function renameUsername(schoolId: string, userId: string, username: string): Promise<boolean> {
  if ((await platformDb().$queryRawUnsafe<unknown[]>(`SELECT 1 FROM public."SuperAdmin" WHERE lower(username) = lower($1)`, username)).length) return false;
  try {
    await x(`UPDATE public."UserDirectory" SET username = $1 WHERE "schoolId" = $2 AND "userId" = $3`, username, schoolId, userId);
    return true;
  } catch (e) {
    if (String((e as Error).message).includes("23505") || /unique/i.test(String((e as Error).message))) return false;
    throw e;
  }
}
export const releaseUsername = (schoolId: string, userId: string) => x(`DELETE FROM public."UserDirectory" WHERE "schoolId" = $1 AND "userId" = $2`, schoolId, userId);
