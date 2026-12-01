import { PrismaClient } from "@prisma/client";

/**
 * The platform registry lives in the shared `public` schema: which schools (tenants) exist, who may log in where, sessions,
 * platform admins, 2FA secrets and the platform audit log. Each school's own data lives in its own `school_<code>` schema.
 * Everything here is raw SQL so it works before any school exists; `ensureRegistry` is safe to run on every start.
 */
export const RESERVED_CODES = new Set([
  "public", "super", "admin", "api", "www", "app", "auth", "login", "root", "system", "platform", "template", "test", "demo",
  "information_schema", "pg", "postgres", "default", "null", "none", "all",
]);
const CODE_RE = /^[a-z][a-z0-9]{1,19}$/;

/** Throws unless `code` is safe to use in a schema name. The only way a school code may reach SQL. */
export function assertSchoolCode(code: string): string {
  if (!CODE_RE.test(code) || RESERVED_CODES.has(code) || code.startsWith("pg")) throw new Error("School code: 2-20 lowercase letters/digits, starting with a letter, and not a reserved word");
  return code;
}
export const schemaOf = (code: string) => `school_${assertSchoolCode(code)}`;

/** DATABASE_URL with the `schema=` part replaced (the database, user and password stay the same). */
export function dbUrl(schema: string, connectionLimit?: number): string {
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error("DATABASE_URL is not set");
  const u = new URL(base);
  u.searchParams.set("schema", schema);
  if (connectionLimit) u.searchParams.set("connection_limit", String(connectionLimit));
  return u.toString();
}

let platform: PrismaClient | null = null;
/** Client on the shared `public` schema. Only for registry SQL (always schema-qualified, never the app tables). */
export function platformDb(): PrismaClient {
  return (platform ??= new PrismaClient({ datasources: { db: { url: dbUrl("public", 5) } } }));
}

const DDL = [
  `CREATE TABLE IF NOT EXISTS public."School" (
    id text PRIMARY KEY, code text NOT NULL UNIQUE, name text NOT NULL, schema text NOT NULL UNIQUE,
    status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED')),
    modules text[] NOT NULL DEFAULT '{}', "deviceKeyHash" text, "createdAt" timestamptz NOT NULL DEFAULT now(),
    logo text, "loginImage" text, address text, plan text, "studentLimit" integer, "expiresOn" text)`,
  `CREATE TABLE IF NOT EXISTS public."UserDirectory" (
    username text NOT NULL, "schoolId" text NOT NULL REFERENCES public."School"(id) ON DELETE CASCADE,
    "userId" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now(), PRIMARY KEY ("schoolId", "userId"))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "UserDirectory_username_ci" ON public."UserDirectory" (lower(username))`,
  `CREATE TABLE IF NOT EXISTS public."SuperAdmin" (
    id text PRIMARY KEY, username text NOT NULL, "passwordHash" text NOT NULL, status text NOT NULL DEFAULT 'ACTIVE', "createdAt" timestamptz NOT NULL DEFAULT now(),
    role text NOT NULL DEFAULT 'OWNER')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "SuperAdmin_username_ci" ON public."SuperAdmin" (lower(username))`,
  `CREATE TABLE IF NOT EXISTS public."Session" (
    id text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('TENANT','SUPER')), "schoolId" text REFERENCES public."School"(id) ON DELETE CASCADE,
    "userId" text NOT NULL, "refreshHash" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now(), "expiresAt" timestamptz NOT NULL,
    "revokedAt" timestamptz, ip text, "userAgent" text, "impersonatedBy" text, "prevHash" text, "rotatedAt" timestamptz)`,
  `CREATE INDEX IF NOT EXISTS "Session_user" ON public."Session" ("schoolId", "userId")`,
  `CREATE TABLE IF NOT EXISTS public."UserTotp" (
    scope text NOT NULL, "userId" text NOT NULL, secret text NOT NULL, enabled boolean NOT NULL DEFAULT false, "createdAt" timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (scope, "userId"))`,
  `CREATE TABLE IF NOT EXISTS public."AuditLog" (
    id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), actor text NOT NULL, "schoolId" text, action text NOT NULL, detail jsonb)`,
  `CREATE TABLE IF NOT EXISTS public."Payment" (
    id text PRIMARY KEY, "schoolId" text NOT NULL REFERENCES public."School"(id) ON DELETE CASCADE, amount integer NOT NULL,
    "paidOn" text NOT NULL, mode text NOT NULL DEFAULT '', note text NOT NULL DEFAULT '', "createdBy" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS public."SupportRequest" (
    id text PRIMARY KEY, "schoolId" text NOT NULL REFERENCES public."School"(id) ON DELETE CASCADE, username text NOT NULL, role text NOT NULL,
    name text NOT NULL, phone text NOT NULL, message text NOT NULL, status text NOT NULL DEFAULT 'OPEN', "createdAt" timestamptz NOT NULL DEFAULT now(), "handledBy" text, "handledAt" timestamptz, note text)`,
  `CREATE TABLE IF NOT EXISTS public."Usage" (
    day text NOT NULL, "schoolId" text NOT NULL REFERENCES public."School"(id) ON DELETE CASCADE, module text NOT NULL, role text NOT NULL,
    reads integer NOT NULL DEFAULT 0, writes integer NOT NULL DEFAULT 0, errors integer NOT NULL DEFAULT 0, ms bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (day, "schoolId", module, role))`,
  `CREATE TABLE IF NOT EXISTS public."Charge" (
    id text PRIMARY KEY, "schoolId" text NOT NULL REFERENCES public."School"(id) ON DELETE CASCADE, amount integer NOT NULL,
    "chargedOn" text NOT NULL, note text NOT NULL DEFAULT '', "createdBy" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS public."Plan" (
    id text PRIMARY KEY, name text NOT NULL, price integer NOT NULL DEFAULT 0, months integer NOT NULL, "studentLimit" integer,
    modules text[] NOT NULL DEFAULT '{}', "createdAt" timestamptz NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "Plan_name_ci" ON public."Plan" (lower(name))`,
  `CREATE TABLE IF NOT EXISTS public."Announcement" (
    id text PRIMARY KEY, message text NOT NULL, level text NOT NULL DEFAULT 'INFO', "schoolIds" text[] NOT NULL DEFAULT '{}',
    "startsOn" text, "endsOn" text, "createdBy" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now(), audience text NOT NULL DEFAULT 'ALL')`,
];

const SHAPE: Record<string, string> = {
  School: "address,code,createdAt,deviceKeyHash,expiresOn,id,loginImage,logo,modules,name,plan,schema,status,studentLimit",
  UserDirectory: "createdAt,schoolId,userId,username",
  SuperAdmin: "createdAt,id,passwordHash,role,status,username",
  Session: "createdAt,expiresAt,id,impersonatedBy,ip,kind,prevHash,refreshHash,revokedAt,rotatedAt,schoolId,userAgent,userId",
  UserTotp: "createdAt,enabled,scope,secret,userId",
  AuditLog: "action,actor,at,detail,id,schoolId",
};

/**
 * Creates the registry tables when missing. Idempotent. An older, different registry layout (empty tables left in the
 * database by earlier work) is replaced; if any of those tables holds rows this refuses instead of dropping them.
 */
export async function ensureRegistry(db: PrismaClient = platformDb()) {
  // Columns added after the first version of the layout (must run before the layout comparison below).
  await db.$executeRawUnsafe(`ALTER TABLE IF EXISTS public."Session" ADD COLUMN IF NOT EXISTS "prevHash" text, ADD COLUMN IF NOT EXISTS "rotatedAt" timestamptz`);
  await db.$executeRawUnsafe(`ALTER TABLE IF EXISTS public."School" ADD COLUMN IF NOT EXISTS logo text, ADD COLUMN IF NOT EXISTS "loginImage" text, ADD COLUMN IF NOT EXISTS address text,
    ADD COLUMN IF NOT EXISTS plan text, ADD COLUMN IF NOT EXISTS "studentLimit" integer, ADD COLUMN IF NOT EXISTS "expiresOn" text, DROP COLUMN IF EXISTS "lastBackupAt"`);
  await db.$executeRawUnsafe(`ALTER TABLE IF EXISTS public."SuperAdmin" ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'OWNER'`);
  const cols = await db.$queryRawUnsafe<{ t: string; c: string }[]>(
    `select table_name t, string_agg(column_name, ',' order by column_name) c from information_schema.columns where table_schema='public' and table_name in (${Object.keys(SHAPE).map((t) => `'${t}'`).join(",")}) group by table_name`,
  );
  const have = new Map(cols.map((r) => [r.t, r.c]));
  const old = [...have].filter(([t, c]) => c !== [...SHAPE[t].split(",")].sort().join(","));
  if (old.length) {
    for (const t of have.keys()) {
      const [{ n }] = await db.$queryRawUnsafe<{ n: bigint }[]>(`select count(*) n from public."${t}"`);
      if (n > 0n) throw new Error(`public."${t}" has data and an older layout: not replacing it. Check it by hand.`);
    }
    for (const t of have.keys()) await db.$executeRawUnsafe(`DROP TABLE public."${t}" CASCADE`);
  }
  for (const sql of DDL) await db.$executeRawUnsafe(sql);
  await db.$executeRawUnsafe(`ALTER TABLE public."Announcement" ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'ALL'`);
  await db.$executeRawUnsafe(`ALTER TABLE public."SupportRequest" ADD COLUMN IF NOT EXISTS "handledAt" timestamptz, ADD COLUMN IF NOT EXISTS note text`);
  // The first school's own pictures ship with the web app; point its registry row at them once (never overwrites a later change).
  await db.$executeRawUnsafe(`UPDATE public."School" SET logo = '/logo.png', "loginImage" = '/school-building.jpg', address = 'Usthi, 24 Parganas (S) · Estd. 1995' WHERE code = 'skm' AND logo IS NULL AND address IS NULL`);
}
