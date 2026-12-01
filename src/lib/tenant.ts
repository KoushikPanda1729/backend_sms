import { AsyncLocalStorage } from "async_hooks";
import { PrismaClient } from "@prisma/client";
import { assertSchoolCode, dbUrl, schemaOf } from "./registry";

/**
 * Which school the current request (or background job) belongs to. Set once by requireAuth / the device middleware /
 * a job loop with runAsSchool; everything that touches the database reads it through lib/prisma.
 */
export type SchoolRef = { code: string; schema: string };
const store = new AsyncLocalStorage<SchoolRef>();

export const schoolRef = (code: string): SchoolRef => ({ code: assertSchoolCode(code), schema: schemaOf(code) });
export const runAsSchool = <T>(ref: SchoolRef, fn: () => T): T => {
  if (ref.schema !== schemaOf(ref.code)) throw new Error("Bad school reference"); // never trust a hand-built ref
  return store.run(ref, fn);
};
export const currentSchool = (): SchoolRef | undefined => store.getStore();
export function requireSchool(): SchoolRef {
  const s = store.getStore();
  if (!s) throw new Error("No school selected: database used outside a school context");
  return s;
}

// One small PrismaClient per school, least recently used first out. Each holds only a few connections.
const MAX = Number(process.env.TENANT_CLIENTS ?? 30);
const clients = new Map<string, PrismaClient>();

export function clientFor(ref: SchoolRef): PrismaClient {
  let c = clients.get(ref.schema);
  if (c) {
    clients.delete(ref.schema); // re-insert: now the most recently used
  } else {
    c = new PrismaClient({ datasources: { db: { url: dbUrl(ref.schema, Number(process.env.TENANT_CONNECTIONS ?? 3)) } } });
    if (clients.size >= MAX) {
      const oldest = clients.keys().next().value as string;
      void clients.get(oldest)?.$disconnect().catch(() => {});
      clients.delete(oldest);
    }
  }
  clients.set(ref.schema, c);
  return c;
}

/** Closes and forgets a school's client (after it is renamed, deleted or its schema is dropped). */
export async function evictClient(schema: string) {
  const c = clients.get(schema);
  clients.delete(schema);
  await c?.$disconnect().catch(() => {});
}

export const tenantClient = () => clientFor(requireSchool());
