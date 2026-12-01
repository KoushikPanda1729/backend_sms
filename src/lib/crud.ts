import { Router } from "express";
import { prisma } from "./prisma";

type Delegate = {
  findMany: (args?: any) => Promise<any[]>;
  findUnique: (args: any) => Promise<any>;
  create: (args: any) => Promise<any>;
  update: (args: any) => Promise<any>;
  delete: (args: any) => Promise<any>;
};

const FORBIDDEN = new Set(["id", "createdAt", "updatedAt", "__proto__", "constructor", "prototype"]);

/**
 * What a client may set on a row: plain values only. Nested objects (Prisma's connect / create / update / delete),
 * ids, timestamps and prototype keys are dropped, so a request can't re-link a row to another record or write fields it
 * shouldn't. Arrays of plain values and Dates are kept.
 */
export function cleanBody(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return out;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (FORBIDDEN.has(k)) continue;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) continue;
    if (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object")) continue;
    out[k] = v;
  }
  return out;
}

function coerceDates(raw: any, dateFields?: string[]) {
  const body = cleanBody(raw);
  if (!dateFields) return body;
  const out = { ...body };
  for (const field of dateFields) {
    if (out[field] !== undefined && out[field] !== null) out[field] = new Date(out[field] as string);
  }
  return out;
}

/** Basic CRUD router for a Prisma model that has no extra business logic. */
export function crudRouter(modelName: keyof typeof prisma, opts?: { include?: any; orderBy?: any; dateFields?: string[] }) {
  const router = Router();
  // Looked up per request: the database handle belongs to the current school, which is only known once a request is running.
  const delegate = () => prisma[modelName] as unknown as Delegate;

  router.get("/", async (_req, res) => {
    const rows = await delegate().findMany({ include: opts?.include, orderBy: opts?.orderBy });
    res.json(rows);
  });

  router.get("/:id", async (req, res) => {
    const row = await delegate().findUnique({ where: { id: req.params.id }, include: opts?.include });
    if (!row) return res.status(404).json({ error: "Not found" });
    res.json(row);
  });

  router.post("/", async (req, res) => {
    const row = await delegate().create({ data: coerceDates(req.body, opts?.dateFields), include: opts?.include });
    res.status(201).json(row);
  });

  router.put("/:id", async (req, res) => {
    const row = await delegate().update({ where: { id: req.params.id }, data: coerceDates(req.body, opts?.dateFields), include: opts?.include });
    res.json(row);
  });

  router.delete("/:id", async (req, res) => {
    await delegate().delete({ where: { id: req.params.id } });
    res.status(204).send();
  });

  return router;
}
