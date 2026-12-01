import { execFile } from "child_process";
import { createHash, randomBytes, randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import bcrypt from "bcryptjs";
import { assertSchoolCode, dbUrl, platformDb, schemaOf } from "./registry";
import { clientFor, evictClient, runAsSchool, schoolRef } from "./tenant";
import { today, expired, getSchool, listSchools, type SchoolRow } from "./schools";
import { claimUsername } from "./directory";
import { ALL_MODULES, expandModules, isKnownModule } from "./policy";
import { dropAuthCache, platformAudit, revokeUserSessions, strongPassword, PASSWORD_RULE } from "./auth-core";
import { dropWhatsApp, whatsappStateOf } from "./whatsapp";
import { removeTotp } from "./auth-core";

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
    const [device, files, [size], twoStep, payments, charges] = await Promise.all([
      db.deviceState.findUnique({ where: { id: "main" } }),
      db.studentDocument.aggregate({ _sum: { sizeKb: true } }),
      platformDb().$queryRawUnsafe<{ b: bigint }[]>(`select coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint b from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${s.schema}' and c.relkind = 'r'`),
      platformDb().$queryRawUnsafe<{ userId: string }[]>(`SELECT "userId" FROM public."UserTotp" WHERE scope = $1 AND enabled`, s.id),
      platformDb().$queryRawUnsafe<{ id: string; amount: number; paidOn: string; mode: string; note: string; createdBy: string }[]>(`SELECT id, amount, "paidOn", mode, note, "createdBy" FROM public."Payment" WHERE "schoolId" = $1 ORDER BY "paidOn" DESC, "createdAt" DESC`, s.id),
      platformDb().$queryRawUnsafe<{ id: string; amount: number; chargedOn: string; note: string; createdBy: string }[]>(`SELECT id, amount, "chargedOn", note, "createdBy" FROM public."Charge" WHERE "schoolId" = $1 ORDER BY "chargedOn" DESC, "createdAt" DESC`, s.id),
    ]);
    const lastLogin = users.reduce<Date | null>((m, u) => (u.lastLogin && (!m || u.lastLogin > m) ? u.lastLogin : m), null);
    return {
      school: { id: s.id, code: s.code, name: s.name, status: s.status, modules: expandModules(s.modules), createdAt: s.createdAt, logo: s.logo, loginImage: s.loginImage, address: s.address },
      billing: { plan: s.plan, studentLimit: s.studentLimit, expiresOn: s.expiresOn, expired: expired(s), payments, charges },
      health: { lastLogin, whatsapp: whatsappStateOf(code).status, deviceLastSeen: device?.lastSeen ?? null, dbBytes: Number(size.b), fileKb: files._sum.sizeKb ?? 0 },
      counts: { students, staff, users: users.length },
      settings,
      users: users.map((u) => ({ ...u, twoStep: twoStep.some((t) => t.userId === u.id) })),
      recentAudit: lastAudit,
    };
  });
}

export async function need(code: string): Promise<SchoolRow> {
  const s = /^[a-z][a-z0-9]{1,19}$/.test(code) ? await getSchool(code) : null;
  if (!s) throw new SchoolError("School not found", 404);
  return s;
}
export { platformAudit };

/* ───────────── Branding and plan ───────────── */

const IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** An uploaded picture (kept in the registry as a data URL), or null to remove it. */
function picture(v: unknown, what: string): string | null {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || !IMAGE.test(v) || v.length > 700_000) throw new SchoolError(`${what}: a PNG, JPG or WebP picture under 500 KB`);
  return v;
}

/** Changes only the fields that are given. */
export async function setBranding(code: string, b: { logo?: unknown; loginImage?: unknown; address?: unknown }) {
  const s = await need(code);
  const logo = b.logo === undefined ? s.logo : picture(b.logo, "Logo");
  const image = b.loginImage === undefined ? s.loginImage : picture(b.loginImage, "Login picture");
  const address = b.address === undefined ? s.address : String(b.address ?? "").trim().slice(0, 200) || null;
  await x(`UPDATE public."School" SET logo = $1, "loginImage" = $2, address = $3 WHERE id = $4`, logo, image, address, s.id);
}

export async function setPlan(code: string, p: { plan?: unknown; studentLimit?: unknown; expiresOn?: unknown }) {
  const s = await need(code);
  const plan = p.plan === undefined ? s.plan : String(p.plan ?? "").trim().slice(0, 60) || null;
  let limit = s.studentLimit;
  if (p.studentLimit !== undefined) {
    limit = p.studentLimit === null || p.studentLimit === "" ? null : Number(p.studentLimit);
    if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 1_000_000)) throw new SchoolError("Student limit: a whole number, or empty for no limit");
  }
  let expiresOn = s.expiresOn;
  if (p.expiresOn !== undefined) {
    expiresOn = p.expiresOn ? String(p.expiresOn) : null;
    if (expiresOn && !DATE.test(expiresOn)) throw new SchoolError("Expiry date: use YYYY-MM-DD, or empty for no expiry");
  }
  await x(`UPDATE public."School" SET plan = $1, "studentLimit" = $2, "expiresOn" = $3 WHERE id = $4`, plan, limit, expiresOn, s.id);
  dropAuthCache();
}

export async function addPayment(code: string, by: string, p: { amount?: unknown; paidOn?: unknown; mode?: unknown; note?: unknown; extendTo?: unknown }) {
  const s = await need(code);
  const amount = Number(p.amount);
  if (!Number.isInteger(amount) || amount < 1 || amount > 100_000_000) throw new SchoolError("Amount: whole rupees, more than 0");
  if (typeof p.paidOn !== "string" || !DATE.test(p.paidOn)) throw new SchoolError("Payment date: use YYYY-MM-DD");
  if (p.extendTo) await setPlan(code, { expiresOn: p.extendTo }); // checked first, so a bad date records nothing
  await x(`INSERT INTO public."Payment"(id, "schoolId", amount, "paidOn", mode, note, "createdBy") VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    randomUUID(), s.id, amount, p.paidOn, String(p.mode ?? "").slice(0, 40), String(p.note ?? "").slice(0, 300), by);
}
export async function deletePayment(code: string, id: string) {
  const n = await x(`DELETE FROM public."Payment" WHERE id = $1 AND "schoolId" = $2`, id, (await need(code)).id);
  if (!n) throw new SchoolError("Payment not found", 404);
}

/* ───────────── Plan templates ───────────── */

export type Plan = { id: string; name: string; price: number; months: number; studentLimit: number | null; modules: string[] };
export const listPlans = () => platformDb().$queryRawUnsafe<Plan[]>(`SELECT id, name, price, months, "studentLimit", modules FROM public."Plan" ORDER BY price, "createdAt"`);

/** Creates a plan template, or replaces the one with `id`. Schools already on it are not changed. */
export async function savePlan(p: Record<string, unknown>, id?: string) {
  const name = String(p.name ?? "").trim();
  const price = Number(p.price ?? 0);
  const months = Number(p.months);
  const limit = p.studentLimit === null || p.studentLimit === undefined || p.studentLimit === "" ? null : Number(p.studentLimit);
  const modules = p.modules;
  if (name.length < 2 || name.length > 60) throw new SchoolError("Plan name: 2-60 characters");
  if (!Number.isInteger(price) || price < 0 || price > 100_000_000) throw new SchoolError("Price: whole rupees, 0 or more");
  if (!Number.isInteger(months) || months < 1 || months > 120) throw new SchoolError("Length: 1 to 120 months");
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 1_000_000)) throw new SchoolError("Student limit: a whole number, or empty for no limit");
  if (!Array.isArray(modules) || !modules.length || modules.some((m) => typeof m !== "string" || !isKnownModule(m))) throw new SchoolError("Pick at least one module");
  const values = [name, price, months, limit, expandModules(modules as string[])] as const;
  try {
    if (!id) await x(`INSERT INTO public."Plan"(id, name, price, months, "studentLimit", modules) VALUES ($1,$2,$3,$4,$5,$6)`, randomUUID(), ...values);
    else if (!(await x(`UPDATE public."Plan" SET name = $2, price = $3, months = $4, "studentLimit" = $5, modules = $6 WHERE id = $1`, id, ...values))) throw new SchoolError("Plan not found", 404);
  } catch (e) {
    if (/23505|unique/i.test(String((e as Error).message))) throw new SchoolError("A plan with this name already exists", 409);
    throw e;
  }
}
export const deletePlan = async (id: string) => {
  if (!(await x(`DELETE FROM public."Plan" WHERE id = $1`, id))) throw new SchoolError("Plan not found", 404);
};

/** `date` (YYYY-MM-DD) plus whole months; the 31st lands on the last day of a shorter month. */
export function addMonths(date: string, months: number) {
  const [y, m, d] = date.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}

/**
 * Puts a school on a plan: its name, student limit and modules, and an expiry one plan-length after the current expiry
 * (or after today when there is none or it has passed). Optionally records the plan's price as received.
 */
export async function applyPlan(code: string, by: string, planId: string, payment: { record?: boolean; mode?: string }) {
  const s = await need(code);
  const plan = (await listPlans()).find((p) => p.id === planId);
  if (!plan) throw new SchoolError("Plan not found", 404);
  const from = s.expiresOn && s.expiresOn > today() ? s.expiresOn : today();
  const expiresOn = addMonths(from, plan.months);
  await setModules(code, plan.modules);
  await setPlan(code, { plan: plan.name, studentLimit: plan.studentLimit, expiresOn });
  if (plan.price > 0) await addCharge(code, by, { amount: plan.price, note: `${plan.name} plan, until ${expiresOn}` });
  if (payment.record && plan.price > 0) await addPayment(code, by, { amount: plan.price, paidOn: today(), mode: payment.mode ?? "", note: `${plan.name} plan` });
  return { plan: plan.name, expiresOn };
}

/** An amount the school owes (a plan's price, or added by hand). Due = all charges minus all payments. */
export async function addCharge(code: string, by: string, c: { amount?: unknown; chargedOn?: unknown; note?: unknown }) {
  const s = await need(code);
  const amount = Number(c.amount);
  const chargedOn = c.chargedOn ?? today();
  if (!Number.isInteger(amount) || amount < 1 || amount > 100_000_000) throw new SchoolError("Amount: whole rupees, more than 0");
  if (typeof chargedOn !== "string" || !DATE.test(chargedOn)) throw new SchoolError("Date: use YYYY-MM-DD");
  await x(`INSERT INTO public."Charge"(id, "schoolId", amount, "chargedOn", note, "createdBy") VALUES ($1,$2,$3,$4,$5,$6)`, randomUUID(), s.id, amount, chargedOn, String(c.note ?? "").slice(0, 300), by);
}
export async function deleteCharge(code: string, id: string) {
  if (!(await x(`DELETE FROM public."Charge" WHERE id = $1 AND "schoolId" = $2`, id, (await need(code)).id))) throw new SchoolError("Charge not found", 404);
}

/* ───────────── A school's logins, managed from the platform ───────────── */

export async function changeLogin(code: string, userId: string, change: { status?: unknown; password?: unknown; reset2fa?: boolean; signOut?: boolean }) {
  const s = await need(code);
  const { status, password } = change;
  if (status !== undefined && status !== "ACTIVE" && status !== "INACTIVE") throw new SchoolError("status: ACTIVE or INACTIVE");
  if (password !== undefined && (typeof password !== "string" || !strongPassword(password))) throw new SchoolError(PASSWORD_RULE);
  return runAsSchool(schoolRef(code), async () => {
    const db = clientFor(schoolRef(code));
    const u = await db.user.findUnique({ where: { id: userId }, select: { id: true, username: true } });
    if (!u) throw new SchoolError("Login not found", 404);
    if (status !== undefined || password !== undefined) {
      await db.user.update({ where: { id: u.id }, data: { status: status as "ACTIVE" | "INACTIVE" | undefined, passwordHash: typeof password === "string" ? await bcrypt.hash(password, 10) : undefined } });
    }
    if (change.reset2fa) await removeTotp(s.id, u.id);
    if (change.signOut || change.reset2fa || password !== undefined || status === "INACTIVE") await revokeUserSessions(s.id, u.id);
    dropAuthCache();
    return u.username;
  });
}

