import "dotenv/config";
import { ensureRegistry, platformDb } from "../../src/lib/registry";
import { migrateAll } from "../../src/lib/school-admin";

/** Run after adding a Prisma migration: applies it to EVERY school's schema. Take a pg_dump first. */
(async () => {
  await ensureRegistry();
  const r = await migrateAll();
  for (const x of r) console.log(`${x.ok ? "ok  " : "FAIL"} ${x.code}${x.error ? `  ${x.error}` : ""}`);
  await platformDb().$disconnect();
  process.exit(r.every((x) => x.ok) ? 0 : 1);
})();
