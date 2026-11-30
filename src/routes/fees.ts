import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { COACHING_CLASS } from "./students";

export const feesRouter = Router();

type DiscountFields = { discountType?: string | null; discountValue?: number | null };

// PERCENT is taken off `base`; FLAT is rupees. Never more than `base`.
function off(base: number, d: DiscountFields) {
  if (!d.discountType || !d.discountValue) return 0;
  const raw = d.discountType === "PERCENT" ? Math.round((base * d.discountValue) / 100) : d.discountValue;
  return Math.max(0, Math.min(raw, base));
}

const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const describe = (d: DiscountFields) => (d.discountType === "PERCENT" ? `${d.discountValue}%` : rupees(d.discountValue ?? 0));

type ItemRow = { label: string; amount: number } & DiscountFields;
type PaymentRow = { amount: number };
type RecordRow = { paid: number; dueDate: Date; items: ItemRow[]; discountReason?: string | null; payments?: PaymentRow[] } & DiscountFields;

// gross = items total, discount = rupees off (whole-bill or per-fee), amount = what the parent actually pays.
// `paid` is summed fresh from `payments` (the installment ledger) when loaded; the stored `paid` column is
// just a cache for routes/queries that don't include it, kept in sync by /collect.
export function withComputed<R extends RecordRow>(record: R) {
  const items = record.items.map((i) => ({ ...i, discountAmount: off(i.amount, i) }));
  const gross = items.reduce((sum, i) => sum + i.amount, 0);
  const itemOff = items.reduce((sum, i) => sum + i.discountAmount, 0);
  const billOff = off(gross - itemOff, record);
  const discount = itemOff + billOff;
  const amount = gross - discount;
  const paid = record.payments ? record.payments.reduce((sum, p) => sum + p.amount, 0) : record.paid;
  const due = amount - paid;
  const overdue = due > 0 && record.dueDate < new Date();
  const status = due <= 0 ? "PAID" : paid > 0 ? "PARTIAL" : overdue ? "OVERDUE" : "DUE";

  const scope = itemOff > 0 ? "ITEMS" : billOff > 0 ? "WHOLE" : null;
  const what =
    scope === "ITEMS"
      ? items.filter((i) => i.discountAmount > 0).map((i) => `${i.label} ${describe(i)}`).join(", ")
      : scope === "WHOLE"
        ? `${describe(record)} on whole bill`
        : "";
  const discountSummary = what ? `${what}${record.discountReason ? ` — ${record.discountReason}` : ""}` : "";
  return { ...record, items, gross, discount, amount, paid, due, status, discountScope: scope, discountSummary };
}

const lineSchema = z.object({
  type: z.enum(["PERCENT", "FLAT"]),
  value: z.number().int("Discount must be a whole number").min(1, "Discount must be at least 1"),
});
// The discount reason is optional. (If left empty the bill just shows the discount without a reason.)
const reasonSchema = z.string().trim().max(200, "Reason is too long (200 characters at most)").optional().default("");
const discountSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("WHOLE"), reason: reasonSchema }).merge(lineSchema),
  z.object({
    mode: z.literal("ITEMS"),
    reason: reasonSchema,
    items: z.array(z.object({ label: z.string() }).merge(lineSchema)).min(1, "Pick at least one fee head"),
  }),
]);

type DiscountColumns = { discountType: string | null; discountValue: number | null; discountReason: string | null; discountBy: string | null };
const NO_DISCOUNT: DiscountColumns = { discountType: null, discountValue: null, discountReason: null, discountBy: null };
type ItemDiscounts = Record<string, { type: string; value: number }>;
type ParsedDiscount = { bill: DiscountColumns; itemDiscounts: ItemDiscounts };
const CLEARED: ParsedDiscount = { bill: NO_DISCOUNT, itemDiscounts: {} };

const percentOk = (d: { type: string; value: number }) => d.type !== "PERCENT" || d.value <= 100;

/** Validates a client discount against the bill's items and maps it to FeeRecord / FeeRecordItem columns. */
function parseDiscount(input: unknown, items: { label: string; amount: number }[], by: string): { error: string } | ParsedDiscount {
  const parsed = discountSchema.safeParse(input);
  if (!parsed.success) return { error: `discount.${parsed.error.issues[0].path.join(".")}: ${parsed.error.issues[0].message}` };
  const d = parsed.data;
  const gross = items.reduce((sum, i) => sum + i.amount, 0);

  if (d.mode === "WHOLE") {
    if (!percentOk(d)) return { error: "discount.value: Percent discount cannot be more than 100" };
    if (d.type === "FLAT" && d.value > gross) return { error: "discount.value: Discount cannot be more than the bill total" };
    return { bill: { discountType: d.type, discountValue: d.value, discountReason: d.reason, discountBy: by }, itemDiscounts: {} };
  }

  const itemDiscounts: ItemDiscounts = {};
  for (const line of d.items) {
    const item = items.find((i) => i.label === line.label);
    if (!item) return { error: `discount.items: "${line.label}" is not on this bill` };
    if (itemDiscounts[line.label]) return { error: `discount.items: "${line.label}" is listed twice` };
    if (!percentOk(line)) return { error: `discount.items: ${line.label} — percent cannot be more than 100` };
    if (line.type === "FLAT" && line.value > item.amount) return { error: `discount.items: ${line.label} — discount cannot be more than its amount` };
    itemDiscounts[line.label] = { type: line.type, value: line.value };
  }
  return { bill: { discountType: null, discountValue: null, discountReason: d.reason, discountBy: by }, itemDiscounts };
}

const standingParsed = (s: { standingDiscountPercent: number; standingDiscountReason: string | null }): ParsedDiscount =>
  s.standingDiscountPercent > 0
    ? {
        bill: {
          discountType: "PERCENT",
          discountValue: s.standingDiscountPercent,
          discountReason: `Standing discount${s.standingDiscountReason ? `: ${s.standingDiscountReason}` : ""}`,
          discountBy: "system",
        },
        itemDiscounts: {},
      }
    : CLEARED;

const withItemDiscounts = (items: { feeHeadId?: string; label: string; amount: number }[], d: ItemDiscounts) =>
  items.map((i) => ({
    ...i,
    discountType: d[i.label]?.type ?? null,
    discountValue: d[i.label]?.value ?? null,
  }));

const currentUsername = async (userId?: string) =>
  (userId ? (await prisma.user.findUnique({ where: { id: userId }, select: { username: true } }))?.username : null) ?? "unknown";

type Student = { id: string; name: string; admissionNo: string };
/** Appends to the permanent discount history. Never fails the request. */
async function logDiscount(
  record: { id: string; reason: string | null; by: string | null; computed: ReturnType<typeof withComputed> },
  student: Student,
  action: "APPLIED" | "CHANGED" | "REMOVED",
  summary: string,
) {
  const c = record.computed;
  await prisma.feeDiscountLog
    .create({
      data: {
        feeRecordId: record.id,
        studentId: student.id,
        studentName: student.name,
        admissionNo: student.admissionNo,
        action,
        scope: c.discountScope ?? "WHOLE",
        detail: (record.reason && summary.endsWith(` — ${record.reason}`) ? summary.slice(0, -(record.reason.length + 3)) : summary) || "—",
        grossAmount: c.gross,
        discountAmount: c.discount,
        netAmount: c.amount,
        reason: record.reason ?? "",
        by: record.by ?? "unknown",
      },
    })
    .catch((e) => console.error("discount log failed", e));
}

// Fee heads (catalog).
export const feeHeadsRouter = Router();
feeHeadsRouter.get("/", async (_req, res) => {
  const rows = await prisma.feeHead.findMany({ include: { classes: { include: { class: true } } } });
  res.json(rows);
});
feeHeadsRouter.post("/", async (req, res) => {
  const { classIds, ...data } = req.body as { classIds: string[]; name: string; frequency: string; amount: number };
  const row = await prisma.feeHead.create({
    data: { ...data, classes: { create: (classIds ?? []).map((classId) => ({ classId })) } } as any,
    include: { classes: { include: { class: true } } },
  });
  res.status(201).json(row);
});
feeHeadsRouter.put("/:id", async (req, res) => {
  const { classIds, ...data } = req.body as { classIds?: string[]; name?: string; frequency?: string; amount?: number };
  if (classIds) await prisma.feeHeadClass.deleteMany({ where: { feeHeadId: req.params.id } });
  const row = await prisma.feeHead.update({
    where: { id: req.params.id },
    data: { ...data, classes: classIds ? { create: classIds.map((classId) => ({ classId })) } : undefined } as any,
    include: { classes: { include: { class: true } } },
  });
  res.json(row);
});
feeHeadsRouter.delete("/:id", async (req, res) => {
  await prisma.feeHead.delete({ where: { id: req.params.id } });
  res.status(204).send();
});

// Fee records (student bills).
feesRouter.get("/", async (req, res) => {
  const { classId, studentId } = req.query as { classId?: string; studentId?: string };
  const rows = await prisma.feeRecord.findMany({
    where: { studentId: studentId || undefined, student: classId ? { classId } : undefined },
    include: {
      student: { include: { class: true, section: true } },
      items: { include: { feeHead: true } },
      payments: { orderBy: { paidOn: "asc" } },
    },
    orderBy: { dueDate: "desc" },
  });
  res.json(rows.map(withComputed));
});

// Discount history, newest first. Optional ?studentId=.
feesRouter.get("/discount-log", async (req, res) => {
  const { studentId } = req.query as { studentId?: string };
  res.json(
    await prisma.feeDiscountLog.findMany({ where: { studentId: studentId || undefined }, orderBy: { at: "desc" }, take: 500 }),
  );
});

// Corrections history (payments edited / deleted, amounts changed), newest first. Optional ?feeRecordId= or ?studentId=.
feesRouter.get("/change-log", async (req, res) => {
  const { feeRecordId, studentId } = req.query as { feeRecordId?: string; studentId?: string };
  res.json(
    await prisma.feeChangeLog.findMany({
      where: { feeRecordId: feeRecordId || undefined, studentId: studentId || undefined },
      orderBy: { at: "desc" },
      take: 200,
    }),
  );
});

feesRouter.get("/:id", async (req, res) => {
  const row = await prisma.feeRecord.findUnique({
    where: { id: req.params.id },
    include: {
      student: { include: { class: true, section: true } },
      items: { include: { feeHead: true } },
      payments: { orderBy: { paidOn: "asc" } },
    },
  });
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(withComputed(row));
});

type BillInput = {
  dueDate: string;
  headItems: { feeHeadId?: string; label: string; amount: number }[];
  discount?: unknown; // undefined -> standing discount; null -> none
};

/** Validates one student's bill and builds the Prisma create args (nothing is written). */
// Fee heads assigned to the Coaching class are coaching fees: only students with coaching can be billed them.
async function coachingHeadNames() {
  const heads = await prisma.feeHead.findMany({ where: { classes: { some: { class: { name: COACHING_CLASS } } } }, select: { name: true } });
  return new Set(heads.map((h) => h.name));
}

async function prepareBill(
  student: { id: string; inCoaching: boolean; standingDiscountPercent: number; standingDiscountReason: string | null },
  input: BillInput,
  chargeIds: string[],
  by: string,
) {
  // Every line (fee head or a charge typed in by hand) needs a name and a whole-rupee amount.
  for (const i of input.headItems) {
    if (typeof i.label !== "string" || !i.label.trim() || i.label.length > 60) return { error: "items: Every charge needs a name (up to 60 letters)" } as const;
    if (!Number.isInteger(i.amount) || i.amount < 1 || i.amount > 10_000_000) return { error: `items: ${i.label}: amount must be a whole number of rupees, at least 1` } as const;
  }
  if (new Set(input.headItems.map((i) => i.label.trim().toLowerCase())).size !== input.headItems.length) return { error: "items: The same charge is on this bill twice" } as const;
  if (!student.inCoaching) {
    const coaching = await coachingHeadNames();
    const bad = input.headItems.find((i) => coaching.has(i.label));
    if (bad) return { error: `items: ${bad.label} is a coaching fee, but this student is not in coaching` } as const;
  }
  // One-off charges put on this bill: amounts come from the saved charge, never from the client.
  const charges = chargeIds.length
    ? await prisma.additionalFee.findMany({ where: { id: { in: chargeIds }, studentId: student.id, feeRecordId: null } })
    : [];
  if (charges.length !== chargeIds.length) {
    return { error: "additionalFeeIds: a charge is missing, belongs to another student or is already on a bill" } as const;
  }
  const items = [...input.headItems, ...charges.map((c) => ({ label: c.title, amount: c.amount }))];
  if (items.length === 0) return { error: "items: Add at least one fee head or charge" } as const;

  let d: ParsedDiscount;
  if (input.discount === undefined) d = standingParsed(student);
  else if (input.discount === null) d = CLEARED;
  else {
    const r = parseDiscount(input.discount, items, by);
    if ("error" in r) return { error: r.error } as const;
    d = r;
  }

  const data = {
    studentId: student.id,
    dueDate: new Date(input.dueDate),
    items: { create: withItemDiscounts(items, d.itemDiscounts) },
    additionalFees: { connect: charges.map((c) => ({ id: c.id })) },
    ...d.bill,
  };
  return { data, d } as const;
}

const billInclude = { student: { include: { class: true, section: true } }, items: true } as const;

// Custom multi-item bill. `discount` omitted -> the student's standing discount (if any); `null` -> no discount.
// discount = { mode: "WHOLE", type, value, reason } | { mode: "ITEMS", reason, items: [{ label, type, value }] }
feesRouter.post("/", async (req, res) => {
  const { studentId, dueDate, items, discount, additionalFeeIds } = req.body as {
    studentId: string;
    dueDate: string;
    items: BillInput["headItems"];
    discount?: unknown;
    additionalFeeIds?: string[];
  };
  const student = await prisma.student.findUnique({ where: { id: studentId } });
  if (!student) return res.status(400).json({ error: "studentId: Student not found" });

  const by = await currentUsername(req.auth?.userId);
  const prepared = await prepareBill(student, { dueDate, headItems: items ?? [], discount }, [...new Set(additionalFeeIds ?? [])], by);
  if ("error" in prepared) return res.status(400).json({ error: prepared.error });

  const row = await prisma.feeRecord.create({ data: prepared.data, include: billInclude });
  const computed = withComputed(row);
  if (computed.discount > 0) await logDiscount({ id: row.id, reason: prepared.d.bill.discountReason, by: prepared.d.bill.discountBy, computed }, student, "APPLIED", computed.discountSummary);
  res.status(201).json(computed);
});

// The same bill for several students at once (same fee heads, due date and discount).
// `discount` omitted -> each student's own standing discount. `additionalFeeIds` are matched to each charge's student.
// All-or-nothing: if any student's bill is invalid nothing is created. A student who already has an identical
// bill (same due date and fee heads) is skipped, so a double submit can't bill twice.
feesRouter.post("/bulk", async (req, res) => {
  const { studentIds, dueDate, items, discount, additionalFeeIds } = req.body as {
    studentIds: string[];
    dueDate: string;
    items: BillInput["headItems"];
    discount?: unknown;
    additionalFeeIds?: string[];
  };
  const ids = [...new Set(studentIds ?? [])];
  if (ids.length === 0) return res.status(400).json({ error: "studentIds: Pick at least one student" });
  if (ids.length > 200) return res.status(400).json({ error: "studentIds: At most 200 students at a time" });
  const students = await prisma.student.findMany({ where: { id: { in: ids } } });
  if (students.length !== ids.length) return res.status(400).json({ error: "studentIds: A student was not found" });

  const chargeRows = await prisma.additionalFee.findMany({ where: { id: { in: [...new Set(additionalFeeIds ?? [])] } } });
  if (chargeRows.length !== new Set(additionalFeeIds ?? []).size || chargeRows.some((c) => !ids.includes(c.studentId))) {
    return res.status(400).json({ error: "additionalFeeIds: a charge is missing or belongs to a student who isn't selected" });
  }

  const headLabels = (items ?? []).map((i) => i.label).sort().join("|");
  const due = new Date(dueDate);
  const existing = await prisma.feeRecord.findMany({
    where: { studentId: { in: ids }, dueDate: due },
    include: { items: { select: { label: true, feeHeadId: true } } },
  });
  const alreadyBilled = new Set(
    existing
      .filter((r) => r.items.filter((i) => i.feeHeadId).map((i) => i.label).sort().join("|") === headLabels && headLabels !== "")
      .map((r) => r.studentId),
  );

  const by = await currentUsername(req.auth?.userId);
  const todo = students.filter((s) => !alreadyBilled.has(s.id));
  const prepared = [];
  for (const st of todo) {
    const mine = chargeRows.filter((c) => c.studentId === st.id).map((c) => c.id);
    const p = await prepareBill(st, { dueDate, headItems: items ?? [], discount }, mine, by);
    if ("error" in p) return res.status(400).json({ error: `${st.name}: ${p.error}` });
    prepared.push({ st, p });
  }

  const rows = await prisma.$transaction(prepared.map(({ p }) => prisma.feeRecord.create({ data: p.data, include: billInclude })));
  const created = rows.map(withComputed);
  for (const [n, c] of created.entries()) {
    if (c.discount > 0) {
      const { d } = prepared[n].p;
      await logDiscount({ id: rows[n].id, reason: d.bill.discountReason, by: d.bill.discountBy, computed: c }, prepared[n].st, "APPLIED", c.discountSummary);
    }
  }
  res.status(201).json({ created, skipped: students.filter((s) => alreadyBilled.has(s.id)).map((s) => s.name) });
});

// Bulk-generate bills for every active student in a class from its configured fee heads.
// Idempotent: skips students who already have a bill for this exact due date.
feesRouter.post("/generate", async (req, res) => {
  const { classId, dueDate } = req.body as { classId: string; dueDate: string };
  const heads = await prisma.feeHead.findMany({ where: { classes: { some: { classId } } } });
  if (heads.length === 0) return res.status(400).json({ error: "No fee heads configured for this class" });

  const due = new Date(dueDate);
  const students = await prisma.student.findMany({ where: { classId, status: "ACTIVE" } });
  const coaching = await coachingHeadNames();
  const existing = await prisma.feeRecord.findMany({
    where: { dueDate: due, studentId: { in: students.map((s) => s.id) } },
    select: { studentId: true },
  });
  const alreadyBilled = new Set(existing.map((r) => r.studentId));
  const pending = students.filter((s) => !alreadyBilled.has(s.id));

  const created = await prisma.$transaction(
    pending.map((s) =>
      prisma.feeRecord.create({
        data: {
          studentId: s.id,
          dueDate: due,
          items: { create: heads.filter((h) => s.inCoaching || !coaching.has(h.name)).map((h) => ({ feeHeadId: h.id, label: h.name, amount: h.amount })) },
          ...standingParsed(s).bill,
        },
        include: { items: true },
      }),
    ),
  );
  const computed = created.map(withComputed);
  for (const [n, c] of computed.entries()) {
    if (c.discount > 0) await logDiscount({ id: created[n].id, reason: c.discountReason, by: c.discountBy ?? "system", computed: c }, pending[n], "APPLIED", c.discountSummary);
  }
  res.status(201).json({ created: computed, skipped: alreadyBilled.size });
});

// Edit a bill's due date, line items and/or discount (paid/status are recomputed — use /collect to pay).
// `discount`: object sets it, null removes it, omitted leaves it. A paid bill's discount can't change.
feesRouter.put("/:id", async (req, res) => {
  const { dueDate, items, discount } = req.body as {
    dueDate?: string;
    items?: { feeHeadId?: string; label: string; amount: number }[];
    discount?: unknown;
  };
  const existing = await prisma.feeRecord.findUnique({ where: { id: req.params.id }, include: { items: true, student: true } });
  if (!existing) return res.status(404).json({ error: "Not found" });
  const hadDiscount = withComputed(existing).discount > 0;

  const by = await currentUsername(req.auth?.userId);
  let d: ParsedDiscount | undefined;
  if (discount !== undefined) {
    if (existing.receiptNo) return res.status(409).json({ error: "This bill is already paid, so its discount can't be changed" });
    if (discount === null) d = CLEARED;
    else {
      const r = parseDiscount(discount, items ?? existing.items, by);
      if ("error" in r) return res.status(400).json({ error: r.error });
      d = r;
    }
  }

  const include = { student: { include: { class: true, section: true } }, items: { include: { feeHead: true } } };
  const billData = { dueDate: dueDate ? new Date(dueDate) : undefined, ...(d?.bill ?? {}) };
  let row;
  if (items) {
    await prisma.feeRecordItem.deleteMany({ where: { feeRecordId: req.params.id } });
    row = await prisma.feeRecord.update({
      where: { id: req.params.id },
      data: { ...billData, items: { create: withItemDiscounts(items, d?.itemDiscounts ?? {}) } },
      include,
    });
  } else if (d) {
    const lines = d.itemDiscounts;
    await prisma.$transaction(
      existing.items.map((i) =>
        prisma.feeRecordItem.update({
          where: { id: i.id },
          data: { discountType: lines[i.label]?.type ?? null, discountValue: lines[i.label]?.value ?? null },
        }),
      ),
    );
    row = await prisma.feeRecord.update({ where: { id: req.params.id }, data: billData, include });
  } else {
    row = await prisma.feeRecord.update({ where: { id: req.params.id }, data: billData, include });
  }

  const computed = withComputed(row);
  if (d) {
    const has = computed.discount > 0;
    if (has) await logDiscount({ id: row.id, reason: computed.discountReason ?? "", by, computed }, existing.student, hadDiscount ? "CHANGED" : "APPLIED", computed.discountSummary);
    else if (hadDiscount) await logDiscount({ id: row.id, reason: "Discount removed", by, computed }, existing.student, "REMOVED", "Discount removed");
  }
  res.json(computed);
});

const PAYMENT_MODES = ["Cash", "UPI", "Cheque", "Card", "Bank Transfer"];

/** The date a payment is recorded for: now by default, or an earlier day the cashier picked (YYYY-MM-DD). Never a future day. */
function paymentDate(v: unknown): { date: Date } | { error: string } {
  if (v == null || v === "") return { date: new Date() };
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(new Date(`${v}T12:00:00`).getTime())) return { error: "paidOn: Enter a valid payment date" };
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  if (v > today) return { error: "paidOn: Payment date can't be in the future" };
  if (v < "2000-01-01") return { error: "paidOn: Payment date is too old" };
  return { date: v === today ? now : new Date(`${v}T12:00:00`) }; // noon, so the day never shifts with the time zone
}

// Records one installment payment and issues it its own receipt. `amount` optional -> pays off the full
// remaining due in one go (the old "Collect" behaviour); a partial amount can be collected repeatedly
// until due reaches zero. Fails once the bill is already fully paid.
// One payment against ALL of a student's unpaid bills: it clears the oldest due first and spills into the next.
// Each bill it touches gets its own payment row with its own receipt number.
feesRouter.post("/collect-student", async (req, res) => {
  const { studentId, mode = "Cash", allocations } = req.body as { studentId?: string; mode?: string; allocations?: { billId: string; amount: number }[] };
  if (!studentId) return res.status(400).json({ error: "studentId is required" });
  if (!PAYMENT_MODES.includes(mode)) return res.status(400).json({ error: `Payment mode must be one of: ${PAYMENT_MODES.join(", ")}` });
  if (!allocations?.length) return res.status(400).json({ error: "Choose at least one bill and an amount" });
  const include = { items: true, payments: true, student: { include: { class: true, section: true } } } as const;
  const records = await prisma.feeRecord.findMany({ where: { studentId }, include, orderBy: [{ dueDate: "asc" }, { id: "asc" }] });
  // Each chosen bill gets exactly the amount typed for it (never more than its due). Oldest bills are recorded first.
  const plan: { r: (typeof records)[number]; due: number; amount: number }[] = [];
  for (const r of records) {
    const a = allocations.find((x) => x.billId === r.id);
    if (!a) continue;
    const due = withComputed(r).due;
    const amount = Number(a.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "amount: Enter a valid amount for every chosen bill" });
    if (amount > due) return res.status(400).json({ error: `amount: Cannot exceed the due of ₹${due} on a bill` });
    plan.push({ r, due, amount });
  }
  if (plan.length !== allocations.length) return res.status(400).json({ error: "One of the chosen bills does not belong to this student" });
  const when = paymentDate(req.body?.paidOn);
  if ("error" in when) return res.status(400).json({ error: when.error });

  const out = await prisma.$transaction(async (tx) => {
    const year = new Date().getFullYear();
    const paidOn = when.date;
    const done: { feeRecordId: string; paymentId: string }[] = [];
    for (const { r, due, amount } of plan) {
      const { last } = await tx.receiptCounter.upsert({ where: { year }, create: { year, last: 1 }, update: { last: { increment: 1 } } });
      const receiptNo = `RCPT${year}${String(last).padStart(5, "0")}`;
      const pay = await tx.feePayment.create({ data: { feeRecordId: r.id, amount, paymentMode: mode, receiptNo, paidOn } });
      await tx.feeRecord.update({
        where: { id: r.id },
        data: { paid: { increment: amount }, status: amount >= due ? "PAID" : "PARTIAL", paidOn, paymentMode: mode, receiptNo },
      });
      done.push({ feeRecordId: r.id, paymentId: pay.id });
    }
    return done;
  });
  res.json({ collected: plan.reduce((t, x) => t + x.amount, 0), payments: out });
});

feesRouter.post("/:id/collect", async (req, res) => {
  const mode = req.body?.mode ?? "Cash";
  if (!PAYMENT_MODES.includes(mode)) return res.status(400).json({ error: `Payment mode must be one of: ${PAYMENT_MODES.join(", ")}` });

  const include = { items: true, payments: true, student: { include: { class: true, section: true } } } as const;
  const record = await prisma.feeRecord.findUnique({ where: { id: req.params.id }, include });
  if (!record) return res.status(404).json({ error: "Not found" });

  const computed = withComputed(record);
  if (computed.due <= 0) return res.status(409).json({ error: "This bill is already fully paid" });

  const amountInput = req.body?.amount;
  const amount = amountInput == null ? computed.due : Number(amountInput);
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "amount: Enter a valid amount" });
  if (amount > computed.due) return res.status(400).json({ error: `amount: Cannot exceed the due of ₹${computed.due}` });
  const when = paymentDate(req.body?.paidOn);
  if ("error" in when) return res.status(400).json({ error: when.error });

  const row = await prisma.$transaction(async (tx) => {
    const year = new Date().getFullYear();
    const { last } = await tx.receiptCounter.upsert({
      where: { year },
      create: { year, last: 1 },
      update: { last: { increment: 1 } },
    });
    const receiptNo = `RCPT${year}${String(last).padStart(5, "0")}`;
    const paidOn = when.date;
    await tx.feePayment.create({ data: { feeRecordId: record.id, amount, paymentMode: mode, receiptNo, paidOn } });
    return tx.feeRecord.update({
      where: { id: req.params.id },
      data: {
        paid: { increment: amount },
        status: amount >= computed.due ? "PAID" : "PARTIAL",
        paidOn,
        paymentMode: mode,
        receiptNo,
      },
      include,
    });
  });
  res.json(withComputed(row));
});

// ---- Corrections: fix a wrong payment or a wrong fee amount. Every change needs a reason and is logged. ----

// The reason is optional: when it is left empty the change log says "(no reason given)".
const reasonOk = z.string().trim().max(200, "Reason is too long (200 characters at most)").optional().transform((v) => v || "(no reason given)");
const billInclude2 = { items: { include: { feeHead: true } }, payments: { orderBy: { paidOn: "asc" } }, student: { include: { class: true, section: true } } } as const;

/** Re-derives the cached paid / status / latest-payment columns on a bill from its payments. */
async function syncBillCache(tx: Pick<typeof prisma, "feeRecord" | "feePayment">, id: string) {
  const row = await tx.feeRecord.findUniqueOrThrow({ where: { id }, include: { items: true, payments: { orderBy: { paidOn: "asc" } } } });
  const c = withComputed(row);
  const last = row.payments[row.payments.length - 1];
  return tx.feeRecord.update({
    where: { id },
    data: {
      paid: c.paid,
      status: c.status as "PAID" | "PARTIAL" | "OVERDUE" | "DUE",
      paidOn: last?.paidOn ?? null,
      paymentMode: last?.paymentMode ?? null,
      receiptNo: last?.receiptNo ?? null,
    },
    include: billInclude2,
  });
}

async function logChange(record: { id: string; student: Student }, action: string, detail: string, reason: string, by: string) {
  await prisma.feeChangeLog
    .create({
      data: { feeRecordId: record.id, studentId: record.student.id, studentName: record.student.name, admissionNo: record.student.admissionNo, action, detail, reason, by },
    })
    .catch((e) => console.error("change log failed", e));
}

// Edit one payment: amount, date and/or mode. Its receipt number stays the same.
feesRouter.put("/:id/payments/:paymentId", async (req, res) => {
  const r = z
    .object({
      amount: z.number().int("Amount must be a whole number").min(1, "Amount must be at least 1").optional(),
      paidOn: z.string().refine((v) => !Number.isNaN(new Date(v).getTime()) && new Date(v) <= new Date(), "Payment date can't be in the future").optional(),
      paymentMode: z.enum(PAYMENT_MODES as [string, ...string[]]).optional(),
      reason: reasonOk,
    })
    .safeParse(req.body);
  if (!r.success) return res.status(400).json({ error: r.error.issues[0].message });
  const { amount, paidOn, paymentMode, reason } = r.data;

  const bill = await prisma.feeRecord.findUnique({ where: { id: req.params.id }, include: { items: true, payments: true, student: true } });
  const pay = bill?.payments.find((p) => p.id === req.params.paymentId);
  if (!bill || !pay) return res.status(404).json({ error: "Payment not found" });

  const net = withComputed(bill).amount;
  const otherPaid = bill.payments.filter((p) => p.id !== pay.id).reduce((s, p) => s + p.amount, 0);
  if (amount !== undefined && otherPaid + amount > net) return res.status(400).json({ error: `amount: Total paid can't be more than the bill amount of ${rupees(net)}` });

  const changes: string[] = [];
  if (amount !== undefined && amount !== pay.amount) changes.push(`amount ${rupees(pay.amount)} → ${rupees(amount)}`);
  if (paymentMode && paymentMode !== pay.paymentMode) changes.push(`mode ${pay.paymentMode} → ${paymentMode}`);
  if (paidOn && new Date(paidOn).toDateString() !== pay.paidOn.toDateString()) changes.push(`date ${pay.paidOn.toISOString().slice(0, 10)} → ${paidOn.slice(0, 10)}`);
  if (changes.length === 0) return res.status(400).json({ error: "Nothing was changed" });

  const row = await prisma.$transaction(async (tx) => {
    await tx.feePayment.update({
      where: { id: pay.id },
      data: { amount, paymentMode, paidOn: paidOn ? new Date(paidOn) : undefined },
    });
    return syncBillCache(tx, bill.id);
  });
  await logChange(bill, "PAYMENT_EDITED", `${pay.receiptNo}: ${changes.join(", ")}`, reason, await currentUsername(req.auth?.userId));
  res.json(withComputed(row));
});

// Delete a wrong payment (reason in ?reason=). The bill goes back to Due / Partial; the receipt number is not reused.
feesRouter.delete("/:id/payments/:paymentId", async (req, res) => {
  const reason = reasonOk.safeParse(req.query.reason);
  if (!reason.success) return res.status(400).json({ error: reason.error.issues[0].message });
  const bill = await prisma.feeRecord.findUnique({ where: { id: req.params.id }, include: { payments: true, student: true } });
  const pay = bill?.payments.find((p) => p.id === req.params.paymentId);
  if (!bill || !pay) return res.status(404).json({ error: "Payment not found" });

  const row = await prisma.$transaction(async (tx) => {
    await tx.feePayment.delete({ where: { id: pay.id } });
    return syncBillCache(tx, bill.id);
  });
  await logChange(bill, "PAYMENT_DELETED", `${pay.receiptNo}: ${rupees(pay.amount)} (${pay.paymentMode}) removed`, reason.data, await currentUsername(req.auth?.userId));
  res.json(withComputed(row));
});

// Correct the amount of fee heads already on a bill: body { reason, items: [{ id, amount }] }.
feesRouter.put("/:id/items", async (req, res) => {
  const r = z
    .object({
      reason: reasonOk,
      items: z.array(z.object({ id: z.string(), amount: z.number().int("Amount must be a whole number").min(1, "Amount must be at least 1") })).min(1),
    })
    .safeParse(req.body);
  if (!r.success) return res.status(400).json({ error: r.error.issues[0].message });

  const bill = await prisma.feeRecord.findUnique({ where: { id: req.params.id }, include: { items: true, payments: true, student: true } });
  if (!bill) return res.status(404).json({ error: "Not found" });

  const changed = r.data.items.flatMap((i) => {
    const old = bill.items.find((x) => x.id === i.id);
    return old && old.amount !== i.amount ? [{ old, amount: i.amount }] : [];
  });
  if (r.data.items.some((i) => !bill.items.some((x) => x.id === i.id))) return res.status(400).json({ error: "items: a fee head is not on this bill" });
  if (changed.length === 0) return res.status(400).json({ error: "Nothing was changed" });

  // The new total (after any discount) must still cover what has already been paid.
  const after = withComputed({ ...bill, items: bill.items.map((x) => ({ ...x, amount: changed.find((c) => c.old.id === x.id)?.amount ?? x.amount })), payments: bill.payments });
  if (after.paid > after.amount) {
    return res.status(400).json({ error: `items: The new bill amount ${rupees(after.amount)} is less than the ${rupees(after.paid)} already paid — correct the payments first` });
  }

  const row = await prisma.$transaction(async (tx) => {
    for (const c of changed) await tx.feeRecordItem.update({ where: { id: c.old.id }, data: { amount: c.amount } });
    return syncBillCache(tx, bill.id);
  });
  await logChange(bill, "ITEMS_EDITED", changed.map((c) => `${c.old.label} ${rupees(c.old.amount)} → ${rupees(c.amount)}`).join(", "), r.data.reason, await currentUsername(req.auth?.userId));
  res.json(withComputed(row));
});

// Delete a bill. If it has payments they go with it (and their receipts), so the reason (?reason=) is kept in the change log,
// which is not deleted along with the bill.
feesRouter.delete("/:id", async (req, res) => {
  const bill = await prisma.feeRecord.findUnique({ where: { id: req.params.id }, include: { payments: true, student: true, items: true } });
  if (!bill) return res.status(404).json({ error: "Not found" });
  const reason = typeof req.query.reason === "string" && req.query.reason.trim() ? req.query.reason.trim().slice(0, 200) : "";
  const amount = withComputed(bill).amount;
  const by = await currentUsername(req.auth?.userId);
  await prisma.feeRecord.delete({ where: { id: req.params.id } });
  await logChange(bill, "BILL_DELETED", `bill of ${rupees(amount)} deleted${bill.payments.length ? ` with ${bill.payments.length} payment(s): ${bill.payments.map((p) => `${p.receiptNo} ${rupees(p.amount)}`).join(", ")}` : ""}`, reason || "(no reason given)", by);
  res.status(204).send();
});
