import { randomBytes } from "node:crypto";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";

// Income & Expenses entries. Read and written with plain SQL so every payment mode in the database (Cash, UPI, Card,
// Cheque, Bank Transfer) works even while the generated Prisma client is older than the schema — it can't be
// regenerated while the dev server holds the engine file.

export type IncomeExpenseRow = {
  id: string;
  type: "INCOME" | "EXPENDITURE";
  date: Date;
  head: string;
  refNo: string;
  description: string;
  mode: string;
  amount: number;
};

const TYPES = ["INCOME", "EXPENDITURE"] as const;
export const MODES = ["CASH", "UPI", "CARD", "CHEQUE", "BANK"] as const;

/** A cuid-shaped id ("c" + creation time in ms, base 36 + random), so the Day Book can still read the time it was saved. */
function newId() {
  const time = Date.now().toString(36).padStart(8, "0");
  const rand = Array.from(randomBytes(16), (b) => (b % 36).toString(36)).join("");
  return `c${time}${rand}`;
}

const SELECT = Prisma.sql`SELECT "id", "type"::text AS "type", "date", "head", "refNo", "description", "mode"::text AS "mode", "amount" FROM "IncomeExpenseEntry"`;

/** Every entry, newest first (also used by the Day Book). */
export function allEntries() {
  return prisma.$queryRaw<IncomeExpenseRow[]>`${SELECT} ORDER BY "date" DESC`;
}
async function findOne(id: string) {
  return (await prisma.$queryRaw<IncomeExpenseRow[]>`${SELECT} WHERE "id" = ${id}`)[0] ?? null;
}

/** Checks the request body. Returns the clean fields, or an error message. */
function parse(body: any): { data: Omit<IncomeExpenseRow, "id" | "date"> & { date: string } } | { error: string } {
  const type = String(body?.type ?? "");
  const mode = String(body?.mode ?? "");
  const date = String(body?.date ?? "").slice(0, 10);
  const head = typeof body?.head === "string" ? body.head.trim() : "";
  const description = typeof body?.description === "string" ? body.description.trim() : "";
  const refNo = typeof body?.refNo === "string" ? body.refNo.trim().slice(0, 60) : "";
  const amount = Number(body?.amount);
  if (!TYPES.includes(type as (typeof TYPES)[number])) return { error: "type: Choose Income or Expense" };
  if (!MODES.includes(mode as (typeof MODES)[number])) return { error: "mode: Choose Cash, UPI, Card, Cheque or Bank Transfer" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "date: Pick a date" };
  if (!head) return { error: "head: Enter the head name" };
  if (!Number.isInteger(amount) || amount <= 0) return { error: "amount: Enter the amount in whole rupees" };
  return { data: { type: type as IncomeExpenseRow["type"], mode, date, head, refNo, description, amount } };
}

/** "EXP" for an expense, "INC" for income. */
const refPrefix = (type: IncomeExpenseRow["type"]) => (type === "INCOME" ? "INC" : "EXP");
/** The present year's last two digits in the school's time zone, e.g. "26" for 2026. */
const yearTag = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).slice(2, 4);

/**
 * Next Ref.No. for a type, e.g. "EXP/26/000001" or "INC/26/000001": one more than the highest number already used with
 * that type this year, so the count starts again at 000001 each new year. Run inside a transaction that holds
 * REF_LOCK, so two entries saved at the same moment never get the same number.
 */
async function nextRefNo(tx: Prisma.TransactionClient, type: IncomeExpenseRow["type"]) {
  const start = `${refPrefix(type)}/${yearTag()}/`;
  const rows = await tx.$queryRaw<{ n: number | null }[]>`
    SELECT MAX(CAST(SUBSTRING("refNo" FROM ${start.length + 1}::int) AS INTEGER)) AS n FROM "IncomeExpenseEntry"
    WHERE "refNo" LIKE ${start + "%"} AND SUBSTRING("refNo" FROM ${start.length + 1}::int) ~ '^[0-9]+$'`;
  return `${start}${String(Number(rows[0]?.n ?? 0) + 1).padStart(6, "0")}`;
}
const REF_LOCK = 7_241_001; // any fixed number; serialises Ref.No. assignment
const lockRefs = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${REF_LOCK})`;

export const incomeExpenditureRouter = Router();

// The Ref.No. the next entry of a type will get (shown in the New Entry popup; the number is fixed when it is saved).
incomeExpenditureRouter.get("/next-ref", async (req, res) => {
  const type = req.query.type === "INCOME" ? "INCOME" : "EXPENDITURE";
  res.json({ refNo: await prisma.$transaction((tx) => nextRefNo(tx, type)) });
});

incomeExpenditureRouter.get("/", async (_req, res) => {
  res.json(await allEntries());
});

incomeExpenditureRouter.get("/:id", async (req, res) => {
  const row = await findOne(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(row);
});

// Ref.No. is always assigned here — any refNo sent by the page is ignored.
incomeExpenditureRouter.post("/", async (req, res) => {
  const p = parse(req.body);
  if ("error" in p) return res.status(400).json({ error: p.error });
  const { type, date, head, description, mode, amount } = p.data;
  const id = newId();
  await prisma.$transaction(async (tx) => {
    await lockRefs(tx);
    const refNo = await nextRefNo(tx, type);
    await tx.$executeRaw`
      INSERT INTO "IncomeExpenseEntry" ("id", "type", "date", "head", "refNo", "description", "mode", "amount")
      VALUES (${id}, ${type}::"IncomeExpenseType", ${date}::date, ${head}, ${refNo}, ${description}, ${mode}::"LedgerMode", ${amount})`;
  });
  res.status(201).json(await findOne(id));
});

// The Ref.No. can't be edited: it is kept, and only replaced with a new one when the entry has none yet or its type
// changed (an expense turned into income needs an INC number).
incomeExpenditureRouter.put("/:id", async (req, res) => {
  const before = await findOne(req.params.id);
  if (!before) return res.status(404).json({ error: "Not found" });
  const p = parse(req.body);
  if ("error" in p) return res.status(400).json({ error: p.error });
  const { type, date, head, description, mode, amount } = p.data;
  await prisma.$transaction(async (tx) => {
    await lockRefs(tx);
    const keep = before.refNo && before.type === type && before.refNo.startsWith(`${refPrefix(type)}/`);
    const refNo = keep ? before.refNo : await nextRefNo(tx, type);
    await tx.$executeRaw`
      UPDATE "IncomeExpenseEntry"
      SET "type" = ${type}::"IncomeExpenseType", "date" = ${date}::date, "head" = ${head}, "refNo" = ${refNo},
          "description" = ${description}, "mode" = ${mode}::"LedgerMode", "amount" = ${amount}
      WHERE "id" = ${req.params.id}`;
  });
  res.json(await findOne(req.params.id));
});

incomeExpenditureRouter.delete("/:id", async (req, res) => {
  await prisma.$executeRaw`DELETE FROM "IncomeExpenseEntry" WHERE "id" = ${req.params.id}`;
  res.status(204).send();
});
