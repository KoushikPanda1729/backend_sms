import { platformDb, schemaOf } from "./registry";
import { schoolRef, type SchoolRef } from "./tenant";

export type SchoolRow = { id: string; code: string; name: string; schema: string; status: "ACTIVE" | "SUSPENDED"; modules: string[]; deviceKeyHash: string | null; createdAt: Date;
  logo: string | null; loginImage: string | null; address: string | null; plan: string | null; studentLimit: number | null; expiresOn: string | null };

/** Today in India as YYYY-MM-DD (how plan dates are stored). */
export const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
/** A plan works up to and including its expiry date; no date = no expiry. */
export const expired = (s: { expiresOn?: string | null }) => !!s.expiresOn && s.expiresOn < today();

const q = <T>(sql: string, ...p: unknown[]) => platformDb().$queryRawUnsafe<T[]>(sql, ...p);

export async function getSchool(code: string): Promise<SchoolRow | null> {
  return (await q<SchoolRow>(`SELECT * FROM public."School" WHERE code = $1`, code))[0] ?? null;
}
export async function getSchoolById(id: string): Promise<SchoolRow | null> {
  return (await q<SchoolRow>(`SELECT * FROM public."School" WHERE id = $1`, id))[0] ?? null;
}
export const listSchools = () => q<SchoolRow>(`SELECT * FROM public."School" ORDER BY "createdAt"`);
/** Schools that may be used right now: not suspended and not past their plan date. */
export const listActiveSchools = async () => (await q<SchoolRow>(`SELECT * FROM public."School" WHERE status = 'ACTIVE' ORDER BY "createdAt"`)).filter((s) => !expired(s));
/** Why a school may not be used right now, or null. Its people can still sign in and see the app locked; no data is served. */
export const lockReason = (s: { status: string | null; expiresOn?: string | null }) =>
  s.status !== "ACTIVE" ? "This school's account is suspended. Please contact support." : expired(s) ? "This school's plan has expired. Please contact support to renew." : null;
export const refOf = (s: Pick<SchoolRow, "code">): SchoolRef => schoolRef(s.code);
void schemaOf;

/** Runs `fn` once for every ACTIVE school, each inside its own school context. One school failing does not stop the others. */
export async function forEachSchool(fn: (s: SchoolRow) => Promise<void>, onError: (s: SchoolRow, e: unknown) => void = (s, e) => console.error(`job failed for school ${s.code}`, e)) {
  const { runAsSchool } = await import("./tenant");
  for (const s of await listActiveSchools()) {
    try {
      await runAsSchool(refOf(s), () => fn(s));
    } catch (e) {
      onError(s, e);
    }
  }
}
