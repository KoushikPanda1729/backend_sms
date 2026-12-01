import { execFile } from "child_process";
import { createHash, randomBytes, randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import bcrypt from "bcryptjs";
import { assertSchoolCode, dbUrl, platformDb, schemaOf } from "./registry";
import { clientFor, evictClient, runAsSchool, schoolRef } from "./tenant";
import { getSchool, listSchools, type SchoolRow } from "./schools";
import { claimUsername } from "./directory";
import { ALL_MODULES, expandModules, isKnownModule } from "./policy";
import { dropAuthCache, platformAudit, revokeUserSessions, strongPassword, PASSWORD_RULE } from "./auth-core";
import { dropWhatsApp } from "./whatsapp";

/**
 * Platform-admin operations on schools. Every school code reaching SQL here has passed assertSchoolCode.
 * A failed createSchool leaves nothing behind (no schema, no registry row, no claimed username).
 */
export class SchoolError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}
const x = (sql: string, ...p: unknown[]) => platformDb().$executeRawUnsafe(sql, ...p);
const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");
const BACKEND_DIR = path.resolve(__dirname, "../..");

/** Runs `prisma migrate deploy` against one school's schema. */
export function migrateSchema(schema: string): Promise<void> {
  const cli = require.resolve("prisma/build/index.js");
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, "migrate", "deploy"], { cwd: BACKEND_DIR, env: { ...process.env, DATABASE_URL: dbUrl(schema) }, timeout: 5 * 60_000, maxBuffer: 10_000_000 }, (err, out, errOut) =>
      err ? reject(new Error(`migrate deploy failed for ${schema}: ${(errOut || out || err.message).toString().slice(-500)}`)) : resolve(),
    );
  });
}

/** Applies every pending migration to every school (run after adding a migration). Returns what happened per school. */
export async function migrateAll(): Promise<{ code: string; ok: boolean; error?: string }[]> {
  const out: { code: string; ok: boolean; error?: string }[] = [];
  for (const s of await listSchools()) {
    try {
      await migrateSchema(s.schema);
      out.push({ code: s.code, ok: true });
    } catch (e) {
      out.push({ code: s.code, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

const CLASS_NAMES = [
  "Class - Pre Nursery", "Class - Lower Nursery", "Class - Upper Nursery", "Class I", "Class II", "Class III", "Class IV", "Class V", "Class VI",
  "Class VII", "Class VIII", "Class IX", "Class X", "Class XI", "Class XII",
];

export type NewSchool = { code: string; name: string; adminUsername: string; adminPassword: string; modules?: string[] };

export async function createSchool(input: NewSchool): Promise<{ school: SchoolRow; deviceKey: string }> {
  let code: string;
  try {
    code = assertSchoolCode(input.code);
  } catch (e) {
    throw new SchoolError((e as Error).message);
  }
  const name = input.name?.trim() ?? "";
  if (name.length < 2 || name.length > 100) throw new SchoolError("School name: 2-100 characters");
  const adminUsername = input.adminUsername?.trim() ?? "";
  if (!/^\S{3,40}$/.test(adminUsername)) throw new SchoolError("Admin username: 3-40 characters, no spaces");
  if (!strongPassword(input.adminPassword ?? "")) throw new SchoolError(`Admin ${PASSWORD_RULE.toLowerCase()}`);
  if (input.modules !== undefined && (!Array.isArray(input.modules) || input.modules.some((m) => !isKnownModule(m)))) throw new SchoolError("Unknown module in the list");
  const modules = expandModules(input.modules ?? ALL_MODULES); // stored as the sub-modules that are on, with whatever they need
  if (await getSchool(code)) throw new SchoolError("A school with this code already exists", 409);

  const id = `sch_${code}`;
  const schema = schemaOf(code);
  const adminId = randomUUID();
  const deviceKey = randomBytes(24).toString("base64url");
  const done = { row: false, schema: false };
  try {
    await x(`INSERT INTO public."School"(id, code, name, schema, modules, "deviceKeyHash") VALUES ($1,$2,$3,$4,$5,$6)`, id, code, name, schema, modules, hashKey(deviceKey));
    done.row = true;
    if (!(await claimUsername(id, adminId, adminUsername))) throw new SchoolError("That admin username is already used by another login", 409);
    await x(`CREATE SCHEMA ${schema}`);
    done.schema = true;
    await migrateSchema(schema);
    await runAsSchool(schoolRef(code), async () => {
      const db = clientFor(schoolRef(code));
      for (const [i, n] of CLASS_NAMES.entries()) {
        const c = await db.class.create({ data: { name: n, order: i + 1 } });
        await db.section.createMany({ data: [{ classId: c.id, name: "A" }, { classId: c.id, name: "B" }] });
      }
      await db.schoolSettings.create({ data: { id: "singleton", schoolName: name } });
      await db.user.create({ data: { id: adminId, username: adminUsername, passwordHash: await bcrypt.hash(input.adminPassword, 10), role: "ADMIN", displayName: "Administrator" } });
    });
  } catch (e) {
    // Undo everything, in reverse order. Each step is allowed to fail quietly: we are already reporting the first error.
    await evictClient(schema);
    if (done.schema) await x(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await x(`DELETE FROM public."UserDirectory" WHERE "schoolId" = $1`, id).catch(() => {});
    await x(`DELETE FROM public."School" WHERE id = $1`, id).catch(() => {});
    throw e;
  }
  const school = (await getSchool(code))!;
  return { school, deviceKey };
}

export async function setStatus(code: string, status: "ACTIVE" | "SUSPENDED") {
  const s = await need(code);
  await x(`UPDATE public."School" SET status = $1 WHERE id = $2`, status, s.id);
  if (status === "SUSPENDED") dropWhatsApp(code); // its WhatsApp stops too
  dropAuthCache(); // the next request from that school is refused at once
}
export async function rename(code: string, name: string) {
  const n = name.trim();
  if (n.length < 2 || n.length > 100) throw new SchoolError("School name: 2-100 characters");
  await x(`UPDATE public."School" SET name = $1 WHERE id = $2`, n, (await need(code)).id);
}
export async function setModules(code: string, modules: string[]) {
  if (!Array.isArray(modules) || modules.some((m) => !isKnownModule(m))) throw new SchoolError("Unknown module in the list");
  await x(`UPDATE public."School" SET modules = $1 WHERE id = $2`, expandModules(modules), (await need(code)).id);
  dropAuthCache();
}
/** A new machine key (the old one stops working at once). Returned once; only its hash is kept. */
export async function rotateDeviceKey(code: string): Promise<string> {
  const key = randomBytes(24).toString("base64url");
  await x(`UPDATE public."School" SET "deviceKeyHash" = $1 WHERE id = $2`, hashKey(key), (await need(code)).id);
  return key;
}

/** Sets a new password for a school's admin and signs that admin out everywhere. */
export async function resetAdmin(code: string, username: string | undefined, newPassword: string) {
  if (!strongPassword(newPassword)) throw new SchoolError(PASSWORD_RULE);
  const s = await need(code);
  return runAsSchool(schoolRef(code), async () => {
    const db = clientFor(schoolRef(code));
    const u = await db.user.findFirst({ where: { role: "ADMIN", ...(username ? { username } : { pageAccess: { isEmpty: true } }) }, orderBy: { createdAt: "asc" } });
    if (!u) throw new SchoolError("No admin login found in that school", 404);
    await db.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(newPassword, 10), status: "ACTIVE" } });
    await revokeUserSessions(s.id, u.id);
    return u.username;
  });
}

/** Removes a school completely. The caller must retype the code. */
export async function deleteSchool(code: string, confirm: string) {
  if (confirm !== code) throw new SchoolError("Type the school code to confirm the delete");
  const s = await need(code);
  dropWhatsApp(code, true);
  await evictClient(s.schema);
  await x(`DROP SCHEMA IF EXISTS ${s.schema} CASCADE`);
  await x(`DELETE FROM public."UserTotp" WHERE scope = $1`, s.id);
  await x(`DELETE FROM public."School" WHERE id = $1`, s.id); // sessions and usernames go with it (ON DELETE CASCADE)
  for (const f of [path.resolve(BACKEND_DIR, `whatsapp-log-${code}.json`)]) fs.rmSync(f, { force: true });
  fs.rmSync(path.resolve(BACKEND_DIR, "local-uploads", code), { recursive: true, force: true });
  dropAuthCache();
}

/** What is in a school, for the platform admin. Never includes password hashes. */
export async function overview(code: string) {
  const s = await need(code);
  return runAsSchool(schoolRef(code), async () => {
    const db = clientFor(schoolRef(code));
    const [students, staff, users, lastAudit, settings] = await Promise.all([
      db.student.count(),
      db.staff.count(),
      db.user.findMany({
        select: { id: true, username: true, displayName: true, role: true, status: true, lastLogin: true, createdAt: true, staff: { select: { name: true, email: true, phone: true } } },
        orderBy: { createdAt: "asc" },
      }),
      db.auditLog.findMany({ orderBy: { at: "desc" }, take: 20, select: { at: true, username: true, method: true, path: true, status: true, impersonatedBy: true } }),
      db.schoolSettings.findFirst({ select: { schoolName: true, phone: true, email: true, address: true, academicYear: true, registrationNo: true, udiseCode: true } }),
    ]);
    return {
      school: { id: s.id, code: s.code, name: s.name, status: s.status, modules: expandModules(s.modules), createdAt: s.createdAt },
      counts: { students, staff, users: users.length },
      settings,
      users,
      recentAudit: lastAudit,
    };
  });
}

async function need(code: string): Promise<SchoolRow> {
  const s = /^[a-z][a-z0-9]{1,19}$/.test(code) ? await getSchool(code) : null;
  if (!s) throw new SchoolError("School not found", 404);
  return s;
}
export { platformAudit };
