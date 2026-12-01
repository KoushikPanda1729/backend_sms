import "dotenv/config";
import { assertSchoolCode, ensureRegistry, platformDb, schemaOf } from "../../src/lib/registry";
import { ALL_MODULES } from "../../src/lib/policy";

/**
 * One-off: turns the current single-school database into the first school (tenant).
 *   npx tsx scripts/tenancy/move-to-tenant.ts <code> "<School name>"        move everything out of `public`
 *   npx tsx scripts/tenancy/move-to-tenant.ts --rollback <code>             move it back into `public`
 * Take a pg_dump first. Runs in one transaction: it either all happens or nothing does. Safe to re-run.
 */
const [a, b, c] = process.argv.slice(2);
const rollback = a === "--rollback";
const code = assertSchoolCode(rollback ? b : a);
const name = rollback ? "" : (b ?? code);
const schema = schemaOf(code);
void c;

async function main() {
  const db = platformDb();
  await ensureRegistry(db);
  const objects = async (from: string) => ({
    tables: (await db.$queryRawUnsafe<{ n: string }[]>(`select tablename n from pg_tables where schemaname='${from}'`)).map((r) => r.n),
    enums: (await db.$queryRawUnsafe<{ n: string }[]>(`select t.typname n from pg_type t join pg_namespace s on s.oid=t.typnamespace where s.nspname='${from}' and t.typtype='e'`)).map((r) => r.n),
  });
  const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

  if (rollback) {
    const { tables, enums } = await objects(schema);
    await db.$transaction(async (tx) => {
      for (const t of tables) await tx.$executeRawUnsafe(`ALTER TABLE ${schema}.${q(t)} SET SCHEMA public`);
      for (const e of enums) await tx.$executeRawUnsafe(`ALTER TYPE ${schema}.${q(e)} SET SCHEMA public`);
      await tx.$executeRawUnsafe(`DELETE FROM public."School" WHERE code = '${code}'`);
      await tx.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${schema}`);
    });
    console.log(`Rolled back: ${tables.length} tables and ${enums.length} enums are in public again; school "${code}" removed from the registry.`);
    return;
  }

  const inPublic = await objects("public");
  const registry = new Set(["School", "UserDirectory", "SuperAdmin", "Session", "UserTotp", "AuditLog"]);
  const tables = inPublic.tables.filter((t) => !registry.has(t));
  const enums = inPublic.enums;
  if (!tables.includes("User") && !(await objects(schema)).tables.includes("User")) throw new Error("No app tables found in public or " + schema);

  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    for (const t of tables) await tx.$executeRawUnsafe(`ALTER TABLE public.${q(t)} SET SCHEMA ${schema}`);
    for (const e of enums) await tx.$executeRawUnsafe(`ALTER TYPE public.${q(e)} SET SCHEMA ${schema}`);
    await tx.$executeRawUnsafe(
      `INSERT INTO public."School"(id, code, name, schema, modules) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (code) DO NOTHING`,
      `sch_${code}`, code, name, schema, ALL_MODULES,
    );
    const users = await tx.$queryRawUnsafe<{ id: string; username: string }[]>(`SELECT id, username FROM ${schema}."User"`);
    let added = 0;
    const clashes: string[] = [];
    for (const u of users) {
      const n = await tx.$executeRawUnsafe(
        `INSERT INTO public."UserDirectory"(username, "schoolId", "userId") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        u.username, `sch_${code}`, u.id,
      );
      if (n) added++;
      else clashes.push(u.username);
    }
    console.log(`Moved ${tables.length} tables and ${enums.length} enums into ${schema}. Directory: ${added} usernames added${clashes.length ? `, CLASHES (need renaming): ${clashes.join(", ")}` : ""}.`);
    if (clashes.length) throw new Error("Username clashes: nothing was changed. Rename those users and run again.");
  });
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => platformDb().$disconnect());
