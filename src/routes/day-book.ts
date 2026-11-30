import { Router } from "express";
import { prisma } from "../lib/prisma";
import { allEntries } from "./income-expenditure";

/**
 * Day Book: every rupee that moved anywhere in the app, in one list.
 *   Credit (money in):  student fee payments (Annual Program charges shown as their own line), Income entries.
 *   Debit (money out):  Expenditure entries, staff salary payments, payments to vendors (Billing) — each payment on the
 *                       day it was made, so a bill paid in parts shows one line per part.
 *   Plus the manual entries typed into the old Day Book (ledger entries).
 * Nothing is stored here — it is read from those records each time, so it is always in step with them.
 */

export type DayBookRow = {
  id: string;
  date: string; // YYYY-MM-DD
  at: string | null; // the moment it was recorded (ISO), for the time of day; null if unknown
  category: string; // "Student Fees" | "Annual Program" | "Income" | "Expense" | "Salary" | "Billing" | "Manual Entry"
  particulars: string; // who / what, e.g. "Riya Sharma (Class V - A) — Tuition Fee, Exam Fee"
  ref: string; // receipt / voucher / invoice no.
  mode: string; // as recorded: Cash, UPI, Cheque, Card, Bank Transfer, Bank
  book: "Cash" | "Bank"; // Cash Book or Bank Book
  debit: number;
  credit: number;
};

const ANNUAL_RE = /annual\s*(program|programme|function|day)/i;
const day = (d: Date) => d.toISOString().slice(0, 10); // for @db.Date columns (stored as midnight UTC)
// The school's calendar day for a real moment (fee payments keep the exact time they were taken).
const localDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
// Prisma's cuid ids start with the creation time in ms (base 36) right after the "c" — the moment a record was saved.
const savedAt = (id: string): string | null => {
  if (!/^c[a-z0-9]{24}$/.test(id)) return null;
  const ms = parseInt(id.slice(1, 9), 36);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
};
const bookOf = (mode: string): "Cash" | "Bank" => (/^cash$/i.test(mode) ? "Cash" : "Bank");
const PRETTY_MODE: Record<string, string> = { CASH: "Cash", BANK: "Bank Transfer", UPI: "UPI", CARD: "Card", CHEQUE: "Cheque" };
const prettyMode = (m: string) => PRETTY_MODE[m] ?? m;

export const dayBookRouter = Router();

dayBookRouter.get("/", async (_req, res) => {
  const [payments, entries, salaries, invoices, ledger] = await Promise.all([
    prisma.feePayment.findMany({
      include: { feeRecord: { include: { items: true, student: { include: { class: true, section: true } } } } },
    }),
    allEntries(), // plain SQL, so entries paid by UPI / Card / Cheque read fine with an older Prisma client
    prisma.salaryPayment.findMany({ include: { staff: true } }),
    prisma.invoice.findMany(),
    prisma.ledgerEntry.findMany(),
  ]);

  // Employee IDs ("EMP/26/00001"), read with plain SQL (the column is newer than the generated Prisma client). A salary
  // payment's Ref.No. is the employee's ID.
  const employeeNos = new Map(
    (await prisma.$queryRaw<{ id: string; employeeNo: string }[]>`SELECT "id", "employeeNo" FROM "Staff"`).map((r) => [r.id, r.employeeNo]),
  );

  const rows: DayBookRow[] = [];

  // Student fee payments. A payment on a bill that has Annual Program charges is split in proportion to the charges,
  // so the Annual Program part shows as its own line (matching the Annual Program Collection card on Accounts).
  for (const p of payments) {
    const bill = p.feeRecord;
    const s = bill.student;
    const who = `${s.name}${s.class ? ` (${s.class.name}${s.section ? ` - ${s.section.name}` : ""})` : ""}`;
    const gross = bill.items.reduce((n, i) => n + i.amount, 0);
    const annualItems = bill.items.filter((i) => ANNUAL_RE.test(i.label));
    const otherItems = bill.items.filter((i) => !ANNUAL_RE.test(i.label));
    const annualGross = annualItems.reduce((n, i) => n + i.amount, 0);
    const annualPart = gross > 0 ? Math.round((p.amount * annualGross) / gross) : 0;
    const base = { date: localDay(p.paidOn), at: p.paidOn.toISOString(), ref: p.receiptNo, mode: p.paymentMode, book: bookOf(p.paymentMode), debit: 0 };
    if (p.amount - annualPart > 0) {
      rows.push({
        ...base,
        id: `fee-${p.id}`,
        category: "Student Fees",
        particulars: `${who} — ${otherItems.map((i) => i.label).join(", ") || "Fees"}`,
        credit: p.amount - annualPart,
      });
    }
    if (annualPart > 0) {
      rows.push({
        ...base,
        id: `annual-${p.id}`,
        category: "Annual Program",
        particulars: `${who} — ${annualItems.map((i) => i.label).join(", ")}`,
        credit: annualPart,
      });
    }
  }

  for (const e of entries) {
    const income = e.type === "INCOME";
    rows.push({
      id: `ie-${e.id}`,
      date: day(e.date),
      at: savedAt(e.id),
      category: income ? "Income" : "Expense",
      particulars: [e.head, e.description].filter(Boolean).join(" — "),
      ref: e.refNo ?? "",
      mode: prettyMode(e.mode),
      book: e.mode === "CASH" ? "Cash" : "Bank",
      debit: income ? 0 : e.amount,
      credit: income ? e.amount : 0,
    });
  }

  for (const sp of salaries) {
    const [y, m] = sp.month.split("-").map(Number);
    const monthName = y && m ? new Date(y, m - 1, 1).toLocaleString("en-IN", { month: "long", year: "numeric" }) : sp.month;
    rows.push({
      id: `salary-${sp.id}`,
      date: day(sp.paidOn),
      at: savedAt(sp.id),
      category: "Salary",
      particulars: `${sp.staff.name} (${sp.staff.role}) — Salary for ${monthName}${sp.note ? ` · ${sp.note}` : ""}`,
      ref: employeeNos.get(sp.staffId) ?? "",
      mode: sp.mode,
      book: bookOf(sp.mode),
      debit: sp.amount,
      credit: 0,
    });
  }

  // Billing: money paid to vendors is money out. Each payment is a debit on its own date and mode (plain SQL — the
  // payments table is newer than the generated Prisma client). A bill marked PAID before part payments existed, with no
  // payment rows, counts as paid in full on the bill's date.
  const hasInvoicePayments = Number(
    (await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'InvoicePayment'`)[0]?.n ?? 0,
  );
  const invoicePayments = hasInvoicePayments
    ? await prisma.$queryRaw<{ id: string; invoiceId: string; date: Date; amount: number; mode: string; note: string; createdAt: Date }[]>`
        SELECT "id", "invoiceId", "date", "amount", "mode", "note", "createdAt" FROM "InvoicePayment"`
    : [];
  const paidBills = new Set(invoicePayments.map((p) => p.invoiceId));
  const billById = new Map(invoices.map((i) => [i.id, i]));
  for (const p of invoicePayments) {
    const inv = billById.get(p.invoiceId);
    if (!inv) continue;
    const mode = prettyMode(p.mode);
    rows.push({
      id: `vendor-pay-${p.id}`,
      date: day(p.date),
      at: p.createdAt.toISOString(),
      category: "Billing",
      particulars: `Paid to ${inv.customer} — ${inv.item}${p.note ? ` · ${p.note}` : ""}`,
      ref: inv.invoiceNo,
      mode,
      book: bookOf(mode),
      debit: Number(p.amount),
      credit: 0,
    });
  }
  for (const inv of invoices) {
    if (inv.status !== "PAID" || paidBills.has(inv.id)) continue;
    rows.push({
      id: `invoice-${inv.id}`,
      date: day(inv.date),
      at: savedAt(inv.id),
      category: "Billing",
      particulars: `Paid to ${inv.customer} — ${inv.item}`,
      ref: inv.invoiceNo,
      mode: "—",
      book: "Cash",
      debit: inv.amount,
      credit: 0,
    });
  }

  for (const l of ledger) {
    rows.push({
      id: `ledger-${l.id}`,
      date: day(l.date),
      at: savedAt(l.id),
      category: "Manual Entry",
      particulars: l.particulars,
      ref: l.voucherNo,
      mode: prettyMode(l.mode),
      book: l.mode === "CASH" ? "Cash" : "Bank",
      debit: l.debit,
      credit: l.credit,
    });
  }

  // Oldest first; the page works out the running balance from this order.
  rows.sort((a, b) => a.date.localeCompare(b.date) || (a.at ?? "").localeCompare(b.at ?? "") || a.id.localeCompare(b.id));
  res.json(rows);
});
