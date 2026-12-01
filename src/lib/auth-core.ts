import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import type { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { platformDb } from "./registry";

/* ───────────── Settings and start-up checks ───────────── */

const DEV_SECRET = "dev-secret";
const secret = () => process.env.JWT_SECRET ?? DEV_SECRET;
export const isProd = () => process.env.NODE_ENV === "production";
export const ACCESS_SECONDS = 15 * 60;
const REFRESH_DAYS = 30;
const REUSE_GRACE_SECONDS = 10;

/** In production, refuse to start with a weak or missing secret, no allowed origins, or a weak platform-admin password. */
export function assertConfig() {
  if (!isProd()) return;
  const bad: string[] = [];
  const s = process.env.JWT_SECRET ?? "";
  if (s.length < 32 || s === DEV_SECRET || /change-in-production|secret$/i.test(s)) bad.push("JWT_SECRET must be a random string of at least 32 characters");
  if (!(process.env.CORS_ORIGINS ?? "").trim()) bad.push("CORS_ORIGINS must list the web app's address(es)");
  if (!strongPassword(process.env.SUPER_ADMIN_PASSWORD ?? "", 12)) bad.push("SUPER_ADMIN_PASSWORD must be at least 12 characters with letters and digits");
  if (bad.length) throw new Error("Refusing to start in production:\n - " + bad.join("\n - "));
}

/** Allowed browser origins. In development, any localhost address is allowed when CORS_ORIGINS is not set. */
export function allowedOrigin(origin: string): boolean {
  const list = (process.env.CORS_ORIGINS ?? "").split(",").map((x) => x.trim().replace(/\/$/, "")).filter(Boolean);
  if (list.includes(origin.replace(/\/$/, ""))) return true;
  return !isProd() && list.length === 0 && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

export const strongPassword = (p: string, min = 8) => p.length >= min && p.length <= 72 && /[A-Za-z]/.test(p) && /\d/.test(p);
export const PASSWORD_RULE = "Password: at least 8 characters, with letters and digits";

/* ───────────── Tokens: tenant and platform tokens use different keys ───────────── */

const derive = (label: string) => createHmac("sha256", secret()).update(`skm-${label}-v1`).digest("hex");
export type TenantClaims = { kind: "tenant"; userId: string; role: string; staffId: string | null; studentId: string | null; sid: string; sch: string; imp?: string };
export type SuperClaims = { kind: "super"; sid: string; name: string };

export const signTenant = (c: Omit<TenantClaims, "kind">) => jwt.sign({ ...c, kind: "tenant" }, derive("tenant"), { expiresIn: ACCESS_SECONDS });
export const signSuper = (c: Omit<SuperClaims, "kind">) => jwt.sign({ ...c, kind: "super" }, derive("super"), { expiresIn: ACCESS_SECONDS });
export function verifyTenant(token: string): TenantClaims | null {
  try {
    const c = jwt.verify(token, derive("tenant")) as TenantClaims;
    return c.kind === "tenant" ? c : null;
  } catch {
    return null;
  }
}
export function verifySuper(token: string): SuperClaims | null {
  try {
    const c = jwt.verify(token, derive("super")) as SuperClaims;
    return c.kind === "super" ? c : null;
  } catch {
    return null;
  }
}

/* ───────────── Sessions and rotating refresh tokens ───────────── */

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const q = <T>(sql: string, ...p: unknown[]) => platformDb().$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => platformDb().$executeRawUnsafe(sql, ...p);

/** Live-check cache: revoking a session, or suspending a school, shows up at once in this process and within 5 s elsewhere. */
const cache = new Map<string, { at: number; v: unknown }>();
export const dropAuthCache = () => cache.clear();
export async function cached<T>(key: string, ms: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v as T;
  const v = await load();
  cache.set(key, { at: Date.now(), v });
  if (cache.size > 5000) cache.clear();
  return v;
}

export type NewSession = { kind: "TENANT" | "SUPER"; schoolId: string | null; userId: string; ip?: string; userAgent?: string; impersonatedBy?: string };
/** Creates a session; returns its id and the refresh token (shown once: only its hash is stored). */
export async function createSession(s: NewSession) {
  const sid = randomUUID();
  const refreshSecret = randomBytes(32).toString("base64url");
  await x(
    `INSERT INTO public."Session"(id, kind, "schoolId", "userId", "refreshHash", "expiresAt", ip, "userAgent", "impersonatedBy") VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' days')::interval, $7, $8, $9)`,
    sid, s.kind, s.schoolId, s.userId, sha(refreshSecret), String(REFRESH_DAYS), s.ip ?? null, (s.userAgent ?? "").slice(0, 200) || null, s.impersonatedBy ?? null,
  );
  return { sid, refresh: `${sid}.${refreshSecret}` };
}

type SessionRow = { id: string; kind: "TENANT" | "SUPER"; schoolId: string | null; userId: string; refreshHash: string; prevHash: string | null; justRotated: boolean; expired: boolean; revokedAt: Date | null; impersonatedBy: string | null };

/**
 * Exchanges a refresh token for a new one (rotation). A token that is no longer the current one for its session means it
 * was copied and used twice: the whole session is revoked.
 *
 * One exception: the token that was replaced in the last few seconds. Two tabs refreshing together send the same cookie; the
 * second one gets `refresh: null` (a new access token, no new cookie: the browser already holds the first answer's cookie).
 */
export async function rotateSession(token: string, kind: "TENANT" | "SUPER"): Promise<{ session: SessionRow; refresh: string | null } | "reuse" | null> {
  const [sid, sec] = token.split(".");
  if (!sid || !sec || sid.length > 64) return null;
  const [s] = await q<SessionRow>(`SELECT id, kind, "schoolId", "userId", "refreshHash", "prevHash", coalesce("rotatedAt" > now() - interval '${REUSE_GRACE_SECONDS} seconds', false) AS "justRotated", "expiresAt" < now() AS expired, "revokedAt", "impersonatedBy" FROM public."Session" WHERE id = $1`, sid);
  if (!s || s.kind !== kind || s.revokedAt || s.expired) return null;
  const given = sha(sec);
  if (!same(s.refreshHash, given)) {
    if (s.justRotated && s.prevHash && same(s.prevHash, given)) return { session: s, refresh: null };
    await revokeSession(sid);
    return "reuse";
  }
  const next = randomBytes(32).toString("base64url");
  // Only one of two simultaneous refreshes can rotate; the other is answered like a just-replaced token.
  const n = await x(`UPDATE public."Session" SET "prevHash" = "refreshHash", "rotatedAt" = now(), "refreshHash" = $1, "expiresAt" = now() + ($2 || ' days')::interval WHERE id = $3 AND "refreshHash" = $4`, sha(next), String(REFRESH_DAYS), sid, s.refreshHash);
  if (!n) return { session: s, refresh: null };
  return { session: s, refresh: `${sid}.${next}` };
}

export async function revokeSession(sid: string) {
  await x(`UPDATE public."Session" SET "revokedAt" = now() WHERE id = $1 AND "revokedAt" IS NULL`, sid);
  dropAuthCache();
}
export async function revokeUserSessions(schoolId: string, userId: string) {
  await x(`UPDATE public."Session" SET "revokedAt" = now() WHERE "schoolId" = $1 AND "userId" = $2 AND "revokedAt" IS NULL`, schoolId, userId);
  dropAuthCache();
}
export async function revokeSchoolSessions(schoolId: string) {
  await x(`UPDATE public."Session" SET "revokedAt" = now() WHERE "schoolId" = $1 AND "revokedAt" IS NULL`, schoolId);
  dropAuthCache();
}

/** Is this session still valid, and for which school (active or not)? Cached for 5 seconds. */
export function sessionLive(sid: string) {
  return cached(`s:${sid}`, 5000, async () => {
    const [r] = await q<{ ok: boolean; userId: string; schoolId: string | null; code: string | null; status: string | null; modules: string[] | null; expiresOn: string | null; studentLimit: number | null; impersonatedBy: string | null }>(
      `SELECT (s."revokedAt" IS NULL AND s."expiresAt" > now()) AS ok, s."userId", s."schoolId", sc.code, sc.status, sc.modules, sc."expiresOn", sc."studentLimit", s."impersonatedBy"
       FROM public."Session" s LEFT JOIN public."School" sc ON sc.id = s."schoolId" WHERE s.id = $1`,
      sid,
    );
    return r ?? null;
  });
}

/* ───────────── Cookies ───────────── */

export const readCookie = (req: Request, name: string): string | null => {
  const m = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(name + "="));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
};
const cookieBase = (path: string) => `Path=${path}; HttpOnly; SameSite=${process.env.COOKIE_SAMESITE ?? "Lax"}${isProd() ? "; Secure" : ""}`;
export const setRefreshCookie = (res: Response, name: string, path: string, token: string) =>
  res.append("Set-Cookie", `${name}=${encodeURIComponent(token)}; ${cookieBase(path)}; Max-Age=${REFRESH_DAYS * 86400}`);
export const clearRefreshCookie = (res: Response, name: string, path: string) => res.append("Set-Cookie", `${name}=; ${cookieBase(path)}; Max-Age=0`);
/** The mobile app has no cookie jar: it sends `x-client: mobile` and receives / sends the refresh token in the body. */
export const isMobile = (req: Request) => String(req.headers["x-client"] ?? "").toLowerCase() === "mobile";

/* ───────────── Rate limits (in memory: per server process) ───────────── */

const hits = new Map<string, number[]>();
/** True when `key` has been used more than `max` times in the last `windowMs`; counts this call. */
export function limited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 20000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
  return list.length > max;
}
export const clearLimits = () => hits.clear();
export const clientIp = (req: Request) => req.ip ?? req.socket.remoteAddress ?? "unknown";

/* ───────────── Two-step login (TOTP, RFC 6238) ───────────── */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function newTotpSecret() {
  const b = randomBytes(20);
  let bits = "";
  for (const v of b) bits += v.toString(2).padStart(8, "0");
  return (bits.match(/.{1,5}/g) ?? []).map((c) => B32[parseInt(c.padEnd(5, "0"), 2)]).join("");
}
function fromB32(s: string) {
  let bits = "";
  for (const ch of s.replace(/=+$/, "").toUpperCase()) bits += B32.indexOf(ch).toString(2).padStart(5, "0");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}
function totpAt(secretB32: string, counter: number) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", fromB32(secretB32)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, "0");
}
export function verifyTotp(secretB32: string, code: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const c = Math.floor(Date.now() / 30000);
  return [-1, 0, 1].some((d) => same(totpAt(secretB32, c + d), code));
}
export const otpauthUrl = (label: string, secretB32: string) => `otpauth://totp/${encodeURIComponent("SKM School")}:${encodeURIComponent(label)}?secret=${secretB32}&issuer=${encodeURIComponent("SKM School")}`;

export async function totpOf(scope: string, userId: string) {
  return (await q<{ secret: string; enabled: boolean }>(`SELECT secret, enabled FROM public."UserTotp" WHERE scope = $1 AND "userId" = $2`, scope, userId))[0] ?? null;
}
export const saveTotp = (scope: string, userId: string, secretB32: string) =>
  x(`INSERT INTO public."UserTotp"(scope, "userId", secret, enabled) VALUES ($1,$2,$3,false) ON CONFLICT (scope, "userId") DO UPDATE SET secret = $3, enabled = false`, scope, userId, secretB32);
export const enableTotp = (scope: string, userId: string) => x(`UPDATE public."UserTotp" SET enabled = true WHERE scope = $1 AND "userId" = $2`, scope, userId);
export const removeTotp = (scope: string, userId: string) => x(`DELETE FROM public."UserTotp" WHERE scope = $1 AND "userId" = $2`, scope, userId);

/* ───────────── Platform audit ───────────── */

export const platformAudit = (actor: string, action: string, schoolId: string | null, detail?: unknown) =>
  x(`INSERT INTO public."AuditLog"(actor, "schoolId", action, detail) VALUES ($1,$2,$3,$4::jsonb)`, actor, schoolId, action, detail === undefined ? null : JSON.stringify(detail));

/** The current 6-digit code for a secret (for tests and tools; apps use verifyTotp). */
export const totpCode = (secretB32: string, at = Date.now()) => totpAt(secretB32, Math.floor(at / 30000));
