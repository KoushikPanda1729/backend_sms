import { platformDb, schemaOf } from "./registry";
import { schoolRef, type SchoolRef } from "./tenant";

export type SchoolRow = { id: string; code: string; name: string; schema: string; status: "ACTIVE" | "SUSPENDED"; modules: string[]; deviceKeyHash: string | null; createdAt: Date };

const q = <T>(sql: string, ...p: unknown[]) => platformDb().$queryRawUnsafe<T[]>(sql, ...p);

export async function getSchool(code: string): Promise<SchoolRow | null> {
  return (await q<SchoolRow>(`SELECT * FROM public."School" WHERE code = $1`, code))[0] ?? null;
}
export async function getSchoolById(id: string): Promise<SchoolRow | null> {
  return (await q<SchoolRow>(`SELECT * FROM public."School" WHERE id = $1`, id))[0] ?? null;
}
export const listSchools = () => q<SchoolRow>(`SELECT * FROM public."School" ORDER BY "createdAt"`);
export const listActiveSchools = () => q<SchoolRow>(`SELECT * FROM public."School" WHERE status = 'ACTIVE' ORDER BY "createdAt"`);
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
