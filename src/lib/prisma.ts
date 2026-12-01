import type { PrismaClient } from "@prisma/client";
import { tenantClient } from "./tenant";

/**
 * The app's database handle. It is the CURRENT school's client: every use looks up which school the request belongs to
 * and throws when there is none, so a forgotten tenant check can never read or write another school's rows
 * (there is deliberately no default school). Routes keep importing `prisma` as before.
 */
export const prisma = new Proxy({} as PrismaClient, {
  get(_t, prop) {
    const c = tenantClient();
    const v = (c as never)[prop as never] as unknown;
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(c) : v;
  },
});
