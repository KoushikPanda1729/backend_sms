import { randomUUID } from "node:crypto";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { crudRouter } from "../lib/crud";

// Billing invoices (vendor bills). The Invoice No. is always given here, never typed. A bill for a saved vendor (its
// vendor name matches the vendor's) is numbered by that vendor: "INV/<Vendor ID>/1", "…/2", … e.g. INV/VEN/26/00001/3.
// Any other bill gets "INV/26/000001", … (26 = this year), starting again at 000001 each new year.
//
// A bill can be paid in parts — e.g. ₹50,000 owed, ₹10,000 paid this month, the rest later. Each payment is a row in
// "InvoicePayment"; the invoice's status is PAID once its payments add up to its amount and DUE until then (the page
// shows "Partly paid" when something has been paid). A bill marked PAID before payments existed counts as fully paid.
//
// Quantity / unit and payments are read and written with plain SQL, so they work even while the generated Prisma client
// is older than the schema (it can't be regenerated while the dev server holds the engine file). Until the migrations
// that add them have run, invoices simply have no quantity and are paid in full or not at all, as before.

/** The present year's last two digits in the school's time zone, e.g. "26" for 2026. */
const yearTag = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).slice(2, 4);
const todayIso = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** The Vendor ID (e.g. "VEN/26/00001") of the saved vendor with this name, or null (none, or no Vendor table yet). */
async function vendorNoFor(tx: Prisma.TransactionClient, name: string) {
  if (!name.trim()) return null;
  const table = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'Vendor'`;
  if (!Number(table[0]?.n ?? 0)) return null;
  const rows = await tx.$queryRaw<{ vendorNo: string }[]>`
    SELECT "vendorNo" FROM "Vendor" WHERE LOWER(TRIM("name")) = LOWER(TRIM(${name})) ORDER BY "createdAt" LIMIT 1`;
  return rows[0]?.vendorNo ?? null;
}

/**
 * Next Invoice No. for a bill with this vendor name: "INV/<Vendor ID>/<n>" for a saved vendor (n = one more than that
 * vendor's highest), otherwise "INV/<year>/<000001>". Run inside a transaction holding NO_LOCK.
 */
async function nextInvoiceNo(tx: Prisma.TransactionClient, customer = "") {
  const vendorNo = await vendorNoFor(tx, customer);
  const start = vendorNo ? `INV/${vendorNo}/` : `INV/${yearTag()}/`;
  const rows = await tx.$queryRaw<{ n: number | null }[]>`
    SELECT MAX(CAST(SUBSTRING("invoiceNo" FROM ${start.length + 1}::int) AS INTEGER)) AS n FROM "Invoice"
    WHERE "invoiceNo" LIKE ${start + "%"} AND SUBSTRING("invoiceNo" FROM ${start.length + 1}::int) ~ '^[0-9]+$'`;
  const n = Number(rows[0]?.n ?? 0) + 1;
  return `${start}${vendorNo ? n : String(n).padStart(6, "0")}`;
}
const NO_LOCK = 7_241_002; // any fixed number; serialises Invoice No. assignment and payments
const lockNos = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${NO_LOCK})`;

// Whether the newer columns / table exist yet. A "yes" is remembered; a "no" is asked again after a minute, so they
// start being used soon after the migration runs, without a restart.
function schemaCheck(query: () => Promise<boolean>) {
  let state: { ok: boolean; at: number } | null = null;
  return async () => {
    if (state && (state.ok || Date.now() - state.at < 60_000)) return state.ok;
    state = { ok: await query(), at: Date.now() };
    return state.ok;
  };
}
const hasQtyCols = schemaCheck(async () => {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'Invoice' AND column_name IN ('quantity', 'unit')`;
  return Number(rows[0]?.n ?? 0) === 2;
});
const hasPayments = schemaCheck(async () => {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'InvoicePayment'`;
  return Number(rows[0]?.n ?? 0) === 1;
});

export const PAY_MODES = ["CASH", "UPI", "CARD", "CHEQUE", "BANK"] as const;
type Payment = { id: string; date: Date; amount: number; mode: string; note: string };
type Extra = { quantity: number | null; unit: string; paid: number; payments: Payment[] };

/** Adds quantity, unit, the amount paid so far and the payments to invoice rows. */
async function withExtra<T extends { id: string; amount: number; status: string }>(rows: T[]): Promise<(T & Extra)[]> {
  const qty = new Map<string, { quantity: number | null; unit: string }>();
  const pays = new Map<string, Payment[]>();
  if (rows.length) {
    const ids = Prisma.join(rows.map((r) => r.id));
    if (await hasQtyCols()) {
      const got = await prisma.$queryRaw<{ id: string; quantity: number | null; unit: string }[]>`
        SELECT "id", "quantity", "unit" FROM "Invoice" WHERE "id" IN (${ids})`;
      for (const g of got) qty.set(g.id, { quantity: g.quantity == null ? null : Number(g.quantity), unit: g.unit ?? "" });
    }
    if (await hasPayments()) {
      const got = await prisma.$queryRaw<(Payment & { invoiceId: string })[]>`
        SELECT "id", "invoiceId", "date", "amount", "mode", "note" FROM "InvoicePayment"
        WHERE "invoiceId" IN (${ids}) ORDER BY "date" ASC, "createdAt" ASC`;
      for (const g of got) {
        const list = pays.get(g.invoiceId) ?? [];
        list.push({ id: g.id, date: g.date, amount: Number(g.amount), mode: g.mode, note: g.note });
        pays.set(g.invoiceId, list);
      }
    }
  }
  return rows.map((r) => {
    const payments = pays.get(r.id) ?? [];
    // No payment rows: a bill marked PAID (before part payments existed) counts as paid in full.
    const paid = payments.length ? payments.reduce((a, p) => a + p.amount, 0) : r.status === "PAID" ? r.amount : 0;
    return { ...r, ...(qty.get(r.id) ?? { quantity: null, unit: "" }), paid, payments };
  });
}

async function saveQty(tx: Prisma.TransactionClient, id: string, q: { quantity: number | null; unit: string }) {
  if (!(await hasQtyCols())) return;
  await tx.$executeRaw`UPDATE "Invoice" SET "quantity" = ${q.quantity}, "unit" = ${q.unit} WHERE "id" = ${id}`;
}

async function paidSoFar(tx: Prisma.TransactionClient, invoiceId: string) {
  const rows = await tx.$queryRaw<{ n: bigint | null; c: bigint }[]>`
    SELECT SUM("amount") AS n, COUNT(*) AS c FROM "InvoicePayment" WHERE "invoiceId" = ${invoiceId}`;
  return { paid: Number(rows[0]?.n ?? 0), count: Number(rows[0]?.c ?? 0) };
}

async function addPayment(tx: Prisma.TransactionClient, invoiceId: string, p: { date: string; amount: number; mode: string; note: string }) {
  await tx.$executeRaw`
    INSERT INTO "InvoicePayment" ("id", "invoiceId", "date", "amount", "mode", "note")
    VALUES (${randomUUID()}, ${invoiceId}, ${p.date}::date, ${p.amount}, ${p.mode}, ${p.note})`;
}

/**
 * A bill marked PAID before part payments existed has no payment rows. Before its payments change, write that as one
 * payment of the full amount on the bill's date, so it stays paid and the history adds up.
 */
async function settleLegacyPaid(tx: Prisma.TransactionClient, inv: { id: string; amount: number; status: string; date: Date }) {
  if (inv.status !== "PAID") return;
  if ((await paidSoFar(tx, inv.id)).count > 0) return;
  await addPayment(tx, inv.id, { date: inv.date.toISOString().slice(0, 10), amount: inv.amount, mode: "CASH", note: "Marked paid earlier" });
}

/** PAID once the payments cover the amount, DUE until then. */
async function syncStatus(tx: Prisma.TransactionClient, invoiceId: string) {
  await tx.$executeRaw`
    UPDATE "Invoice" i SET "status" = (CASE WHEN COALESCE((SELECT SUM(p."amount") FROM "InvoicePayment" p WHERE p."invoiceId" = i."id"), 0) >= i."amount"
      THEN 'PAID' ELSE 'DUE' END)::"InvoiceStatus"
    WHERE i."id" = ${invoiceId}`;
}

/** Checks a payment in a request body. `max` = the most that may be paid (the balance). */
function parsePayment(body: any, max: number): { data: { date: string; amount: number; mode: string; note: string } } | { error: string } {
  const amount = Number(body?.amount);
  const date = String(body?.date ?? todayIso()).slice(0, 10);
  const mode = String(body?.mode ?? "CASH");
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 200) : "";
  if (!Number.isInteger(amount) || amount <= 0) return { error: "amount: Enter the amount paid in whole rupees" };
  if (amount > max) return { error: `amount: That is more than the balance (₹ ${max.toLocaleString("en-IN")})` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "date: Pick the payment date" };
  if (!PAY_MODES.includes(mode as (typeof PAY_MODES)[number])) return { error: "mode: Choose Cash, UPI, Card, Cheque or Bank Transfer" };
  return { data: { date, amount, mode, note } };
}

/** Checks the request body. Any invoiceNo sent by the page is ignored. */
function parse(body: any) {
  const customer = typeof body?.customer === "string" ? body.customer.trim() : "";
  const item = typeof body?.item === "string" ? body.item.trim() : "";
  const date = String(body?.date ?? "").slice(0, 10);
  const amount = Number(body?.amount);
  const status = body?.status === "PAID" ? "PAID" : "DUE";
  const rawQty = body?.quantity;
  const quantity = rawQty === null || rawQty === undefined || rawQty === "" ? null : Number(rawQty);
  const unit = typeof body?.unit === "string" ? body.unit.trim().slice(0, 30) : "";
  if (!customer) return { error: "customer: Enter the vendor name" };
  if (!item) return { error: "item: Enter the item" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "date: Pick a date" };
  if (!Number.isInteger(amount) || amount <= 0) return { error: "amount: Enter the amount in whole rupees" };
  if (quantity !== null && (!Number.isFinite(quantity) || quantity <= 0)) return { error: "quantity: Enter a quantity above 0" };
  if (quantity !== null && !unit) return { error: "unit: Pick or type a unit" };
  return {
    data: { customer, item, amount, date: new Date(date), status } as const,
    qty: { quantity, unit: quantity === null ? "" : unit },
  };
}

const include = { student: true };
const findInvoice = (id: string) => prisma.invoice.findUnique({ where: { id }, include });
const fail = (res: any, status: number, error: string) => res.status(status).json({ error });

export const invoicesRouter = Router();

// The number the next invoice will get (shown in the New Invoice popup; fixed when it is saved). ?customer=<vendor name>.
invoicesRouter.get("/next-no", async (req, res) => {
  const customer = typeof req.query.customer === "string" ? req.query.customer : "";
  res.json({ invoiceNo: await prisma.$transaction((tx) => nextInvoiceNo(tx, customer)) });
});

invoicesRouter.get("/", async (_req, res) => {
  res.json(await withExtra(await prisma.invoice.findMany({ include, orderBy: { date: "desc" } })));
});

invoicesRouter.get("/:id", async (req, res) => {
  const row = await findInvoice(String(req.params.id));
  if (!row) return fail(res, 404, "Not found");
  res.json((await withExtra([row]))[0]);
});

// New bill. `paidNow` ({ amount, mode, date?, note? }) records a first payment straight away — part or all of it.
invoicesRouter.post("/", async (req, res) => {
  const p = parse(req.body);
  if (p.error !== undefined) return fail(res, 400, p.error);
  const payments = await hasPayments();
  const pay = payments && req.body?.paidNow ? parsePayment(req.body.paidNow, p.data.amount) : null;
  if (pay && "error" in pay) return fail(res, 400, pay.error);
  const row = await prisma.$transaction(async (tx) => {
    await lockNos(tx);
    const created = await tx.invoice.create({ data: { ...p.data, status: payments ? "DUE" : p.data.status, invoiceNo: await nextInvoiceNo(tx, p.data.customer) }, include });
    await saveQty(tx, created.id, p.qty);
    if (pay) await addPayment(tx, created.id, pay.data);
    if (payments) await syncStatus(tx, created.id);
    return created.id;
  });
  res.status(201).json((await withExtra([(await findInvoice(row))!]))[0]);
});

// An invoice keeps its number (one left blank gets the next free one). With payments on, the status follows the
// payments, and the amount can't be lowered below what has already been paid.
invoicesRouter.put("/:id", async (req, res) => {
  const before = await prisma.invoice.findUnique({ where: { id: String(req.params.id) } });
  if (!before) return fail(res, 404, "Not found");
  const p = parse(req.body);
  if (p.error !== undefined) return fail(res, 400, p.error);
  const payments = await hasPayments();
  try {
    await prisma.$transaction(async (tx) => {
      await lockNos(tx);
      if (payments) {
        await settleLegacyPaid(tx, before);
        const { paid } = await paidSoFar(tx, before.id);
        if (p.data.amount < paid) throw new Error(`amount: ₹ ${paid.toLocaleString("en-IN")} has already been paid — the amount can't be less`);
      }
      const invoiceNo = before.invoiceNo.trim() ? before.invoiceNo : await nextInvoiceNo(tx, p.data.customer);
      await tx.invoice.update({ where: { id: before.id }, data: { ...p.data, status: payments ? before.status : p.data.status, invoiceNo } });
      await saveQty(tx, before.id, p.qty);
      if (payments) await syncStatus(tx, before.id);
    });
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("amount:")) return fail(res, 400, e.message);
    throw e;
  }
  res.json((await withExtra([(await findInvoice(before.id))!]))[0]);
});

// Record a payment towards a bill: { amount, date, mode, note }. It can't be more than the balance.
invoicesRouter.post("/:id/payments", async (req, res) => {
  if (!(await hasPayments())) return fail(res, 409, "Part payments aren't set up on the server yet");
  const inv = await prisma.invoice.findUnique({ where: { id: String(req.params.id) } });
  if (!inv) return fail(res, 404, "Not found");
  let error: string | null = null;
  await prisma.$transaction(async (tx) => {
    await lockNos(tx);
    await settleLegacyPaid(tx, inv);
    const { paid } = await paidSoFar(tx, inv.id);
    const pay = parsePayment(req.body, inv.amount - paid);
    if ("error" in pay) {
      error = inv.amount - paid <= 0 ? "amount: This bill is already fully paid" : pay.error;
      return;
    }
    await addPayment(tx, inv.id, pay.data);
    await syncStatus(tx, inv.id);
  });
  if (error) return fail(res, 400, error);
  res.status(201).json((await withExtra([(await findInvoice(inv.id))!]))[0]);
});

// Remove a payment entered by mistake; the bill goes back to owing that much.
invoicesRouter.delete("/:id/payments/:paymentId", async (req, res) => {
  if (!(await hasPayments())) return fail(res, 409, "Part payments aren't set up on the server yet");
  const inv = await prisma.invoice.findUnique({ where: { id: String(req.params.id) } });
  if (!inv) return fail(res, 404, "Not found");
  await prisma.$transaction(async (tx) => {
    await lockNos(tx);
    await tx.$executeRaw`DELETE FROM "InvoicePayment" WHERE "id" = ${req.params.paymentId} AND "invoiceId" = ${inv.id}`;
    await syncStatus(tx, inv.id);
  });
  res.json((await withExtra([(await findInvoice(inv.id))!]))[0]);
});

// DELETE /:id (its payments go with it).
invoicesRouter.use(crudRouter("invoice", { include, orderBy: { date: "desc" }, dateFields: ["date"] }));
