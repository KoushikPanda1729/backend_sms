import { Router } from "express";
import { prisma } from "./prisma";

type Delegate = {
  findMany: (args?: any) => Promise<any[]>;
  findUnique: (args: any) => Promise<any>;
  create: (args: any) => Promise<any>;
  update: (args: any) => Promise<any>;
  delete: (args: any) => Promise<any>;
};

function coerceDates(body: any, dateFields?: string[]) {
  if (!dateFields) return body;
  const out = { ...body };
  for (const field of dateFields) {
    if (out[field] !== undefined && out[field] !== null) out[field] = new Date(out[field]);
  }
  return out;
}

/** Basic CRUD router for a Prisma model that has no extra business logic. */
export function crudRouter(modelName: keyof typeof prisma, opts?: { include?: any; orderBy?: any; dateFields?: string[] }) {
  const router = Router();
  const model = prisma[modelName] as unknown as Delegate;

  router.get("/", async (_req, res) => {
    const rows = await model.findMany({ include: opts?.include, orderBy: opts?.orderBy });
    res.json(rows);
  });

  router.get("/:id", async (req, res) => {
    const row = await model.findUnique({ where: { id: req.params.id }, include: opts?.include });
    if (!row) return res.status(404).json({ error: "Not found" });
    res.json(row);
  });

  router.post("/", async (req, res) => {
    const row = await model.create({ data: coerceDates(req.body, opts?.dateFields), include: opts?.include });
    res.status(201).json(row);
  });

  router.put("/:id", async (req, res) => {
    const row = await model.update({ where: { id: req.params.id }, data: coerceDates(req.body, opts?.dateFields), include: opts?.include });
    res.json(row);
  });

  router.delete("/:id", async (req, res) => {
    await model.delete({ where: { id: req.params.id } });
    res.status(204).send();
  });

  return router;
}
