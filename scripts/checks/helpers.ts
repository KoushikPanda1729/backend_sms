import "dotenv/config";
import type { AddressInfo } from "net";
import { createApp } from "../../src/app";
import { ensureRegistry } from "../../src/lib/registry";
import { ensureSuperAdmin } from "../../src/routes/super";
import { clearLimits } from "../../src/lib/auth-core";

/** Tiny check runner: no framework, just assertions that print and a non-zero exit when one fails. */
let failed = 0;
let passed = 0;
export function check(name: string, ok: unknown, extra?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${extra !== undefined ? `  -> ${typeof extra === "string" ? extra : JSON.stringify(extra)}` : ""}`);
  }
}
export const section = (t: string) => console.log(`\n${t}`);
export const summary = (name: string) => {
  console.log(`\n${name}: ${passed} passed, ${failed} failed`);
  return failed === 0;
};

export async function startServer() {
  await ensureRegistry();
  await ensureSuperAdmin();
  const server = createApp().listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, stop: () => new Promise<void>((r) => server.close(() => r())) };
}

export type Res = { status: number; body: any; cookies: string[] };
export function client(base: string) {
  return async (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; cookie?: string } = {}): Promise<Res> => {
    const r = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await r.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, body, cookies: r.headers.getSetCookie?.() ?? [] };
  };
}
export const cookieOf = (r: Res, name: string) => r.cookies.map((c) => c.split(";")[0]).find((c) => c.startsWith(name + "=")) ?? null;
export { clearLimits };

export const SUPER_USER = process.env.SUPER_ADMIN_USERNAME ?? "superadmin";
export const SUPER_PASS = process.env.SUPER_ADMIN_PASSWORD ?? "";
export const PASS = "Check12345";
