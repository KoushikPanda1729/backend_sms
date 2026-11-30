import { randomUUID } from "node:crypto";
import { Router } from "express";
import { prisma } from "../lib/prisma";
import { crudRouter } from "../lib/crud";

// Inventory items (shared CRUD routes) plus stock keeping: stock in (received / bought) and stock out (used / issued).
// A movement changes the item's quantity in the same transaction, and keeps the stock after it as `balance`. Movements
// are read and written with plain SQL, so this works even while the generated Prisma client is older than the schema.

type MovementRow = { id: string; itemId: string; type: "IN" | "OUT"; quantity: number; date: Date; note: string; balance: number; createdAt: Date };

let table: { ok: boolean; at: number } | null = null;
async function hasMovements() {
  if (table && (table.ok || Date.now() - table.at < 60_000)) return table.ok;
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'InventoryMovement'`;
  table = { ok: Number(rows[0]?.n ?? 0) === 1, at: Date.now() };
  return table.ok;
}
const notReady = (res: any) => res.status(409).json({ error: "Stock in / out isn't set up on the server yet" });
const todayIso = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const listFor = (itemId: string) =>
  prisma.$queryRaw<MovementRow[]>`
    SELECT "id", "itemId", "type", "quantity", "date", "note", "balance", "createdAt" FROM "InventoryMovement"
    WHERE "itemId" = ${itemId} ORDER BY "date" DESC, "createdAt" DESC`;

export const inventoryRouter = Router();

// An item's stock history, newest first.
inventoryRouter.get("/:id/movements", async (req, res) => {
  if (!(await hasMovements())) return res.json([]);
  res.json(await listFor(String(req.params.id)));
});

// { type: "IN" | "OUT", quantity, date?, note? } → { item, movements }. Stock out can't take more than is in stock.
inventoryRouter.post("/:id/movements", async (req, res) => {
  if (!(await hasMovements())) return notReady(res);
  const type = req.body?.type === "OUT" ? "OUT" : req.body?.type === "IN" ? "IN" : null;
  const quantity = Number(req.body?.quantity);
  const date = String(req.body?.date ?? todayIso()).slice(0, 10);
  const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 200) : "";
  if (!type) return res.status(400).json({ error: "type: Choose Stock In or Stock Out" });
  if (!Number.isInteger(quantity) || quantity <= 0) return res.status(400).json({ error: "quantity: Enter a whole number above 0" });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "date: Pick a date" });
  const itemId = String(req.params.id);
  let error: string | null = null;
  await prisma.$transaction(async (tx) => {
    // Lock the item row so two movements at once can't both read the old quantity.
    const item = (await tx.$queryRaw<{ quantity: number; unit: string }[]>`SELECT "quantity", "unit" FROM "InventoryItem" WHERE "id" = ${itemId} FOR UPDATE`)[0];
    if (!item) {
      error = "Not found";
      return;
    }
    const balance = type === "IN" ? item.quantity + quantity : item.quantity - quantity;
    if (balance < 0) {
      error = `quantity: Only ${item.quantity} ${item.unit} in stock`;
      return;
    }
    await tx.$executeRaw`UPDATE "InventoryItem" SET "quantity" = ${balance} WHERE "id" = ${itemId}`;
    await tx.$executeRaw`
      INSERT INTO "InventoryMovement" ("id", "itemId", "type", "quantity", "date", "note", "balance")
      VALUES (${randomUUID()}, ${itemId}, ${type}, ${quantity}, ${date}::date, ${note}, ${balance})`;
  });
  if (error) return res.status(error === "Not found" ? 404 : 400).json({ error });
  res.status(201).json({ item: await prisma.inventoryItem.findUnique({ where: { id: itemId } }), movements: await listFor(itemId) });
});

// Undo a movement entered by mistake: its quantity goes back (a stock in can only be undone while that much is in stock).
inventoryRouter.delete("/:id/movements/:movementId", async (req, res) => {
  if (!(await hasMovements())) return notReady(res);
  const itemId = String(req.params.id);
  let error: string | null = null;
  await prisma.$transaction(async (tx) => {
    const item = (await tx.$queryRaw<{ quantity: number; unit: string }[]>`SELECT "quantity", "unit" FROM "InventoryItem" WHERE "id" = ${itemId} FOR UPDATE`)[0];
    const mv = (await tx.$queryRaw<MovementRow[]>`SELECT * FROM "InventoryMovement" WHERE "id" = ${String(req.params.movementId)} AND "itemId" = ${itemId}`)[0];
    if (!item || !mv) {
      error = "Not found";
      return;
    }
    const next = mv.type === "IN" ? item.quantity - mv.quantity : item.quantity + mv.quantity;
    if (next < 0) {
      error = `quantity: Only ${item.quantity} ${item.unit} in stock — this stock in has already been used`;
      return;
    }
    await tx.$executeRaw`UPDATE "InventoryItem" SET "quantity" = ${next} WHERE "id" = ${itemId}`;
    await tx.$executeRaw`DELETE FROM "InventoryMovement" WHERE "id" = ${mv.id}`;
  });
  if (error) return res.status(error === "Not found" ? 404 : 400).json({ error });
  res.json({ item: await prisma.inventoryItem.findUnique({ where: { id: itemId } }), movements: await listFor(itemId) });
});

// GET / , GET /:id, POST /, PUT /:id, DELETE /:id (its movements go with it).
inventoryRouter.use(crudRouter("inventoryItem"));
