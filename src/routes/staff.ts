import { Router } from "express";
import { Prisma } from "@prisma/client";
import { crudRouter } from "../lib/crud";
import { prisma } from "../lib/prisma";
import { deleteKeys, signKey } from "./uploads";

export const staffRouter = Router();

const canSeePay = (req: any) => ["ADMIN", "ACCOUNTANT"].includes(req.auth?.role);

// ── Employee ID ("EMP/TCR/26/00001" for teachers, "EMP/STF/26/00001" for other staff) ──
// Read and written with plain SQL so it works even while the generated Prisma client is older than the schema (it can't
// be regenerated while the dev server holds the engine file).
const EMP_LOCK = 7_241_002; // any fixed number; serialises Employee ID assignment

/** Employee IDs by staff id (all staff, or just the ones given). */
async function employeeNos(ids?: string[]): Promise<Map<string, string>> {
  const rows = ids
    ? ids.length
      ? await prisma.$queryRaw<{ id: string; employeeNo: string }[]>`SELECT "id", "employeeNo" FROM "Staff" WHERE "id" IN (${Prisma.join(ids)})`
      : []
    : await prisma.$queryRaw<{ id: string; employeeNo: string }[]>`SELECT "id", "employeeNo" FROM "Staff"`;
  return new Map(rows.map((r) => [r.id, r.employeeNo]));
}

/**
 * Gives a staff member the next Employee ID of the present year (India time): "EMP/TCR/26/00001" for a teacher, "EMP/STF/26/00001"
 * for other staff — one more than the highest number used this year in that series, so each count starts again at 00001
 * each new year. Keeps the ID they already have if it is in the right series.
 */
async function assignEmployeeNo(id: string) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EMP_LOCK})`;
    const has = await tx.$queryRaw<{ employeeNo: string; isTeaching: boolean }[]>`SELECT "employeeNo", "isTeaching" FROM "Staff" WHERE "id" = ${id}`;
    if (!has[0]) return;
    const prefix = has[0].isTeaching ? "EMP/TCR" : "EMP/STF";
    if (has[0].employeeNo.startsWith(`${prefix}/`)) return;
    const start = `${prefix}/${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).slice(2, 4)}/`;
    const top = await tx.$queryRaw<{ n: number | null }[]>`
      SELECT MAX(CAST(SUBSTRING("employeeNo" FROM ${start.length + 1}::int) AS INTEGER)) AS n FROM "Staff"
      WHERE "employeeNo" LIKE ${start + "%"} AND SUBSTRING("employeeNo" FROM ${start.length + 1}::int) ~ '^[0-9]+$'`;
    const no = `${start}${String(Number(top[0]?.n ?? 0) + 1).padStart(5, "0")}`;
    await tx.$executeRaw`UPDATE "Staff" SET "employeeNo" = ${no} WHERE "id" = ${id}`;
  });
}

async function view(s: any, pay: boolean, employeeNo?: string) {
  const { photoKey, monthlySalary, ...rest } = s;
  return {
    ...rest,
    employeeNo: employeeNo ?? (await employeeNos([s.id])).get(s.id) ?? "",
    photoUrl: photoKey ? await signKey(photoKey) : null,
    ...(pay ? { monthlySalary } : {}), // salary is for admin/accountant only
  };
}

staffRouter.get("/", async (req, res) => {
  const [rows, nos] = await Promise.all([prisma.staff.findMany(), employeeNos()]);
  res.json(await Promise.all(rows.map((s) => view(s, canSeePay(req), nos.get(s.id) ?? ""))));
});

// ── Employee Due: salary still owed to each employee (admin / accountant only) ──
// Same rule as the staff profile: from the joining month (or the day the record was made) to this month, each month's pay
// is the monthly salary plus that month's earnings minus its deductions; due = all of that − everything paid so far.
const ym = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
function monthsFrom(from: Date) {
  const out: string[] = [];
  const end = ym(new Date());
  for (let y = from.getFullYear(), m = from.getMonth() + 1; `${y}-${String(m).padStart(2, "0")}` <= end; m === 12 ? (y++, (m = 1)) : m++) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
  }
  return out;
}

staffRouter.get("/dues", async (req, res) => {
  if (!canSeePay(req)) return res.status(403).json({ error: "Forbidden for this role" });
  const staff = await prisma.staff.findMany({
    where: { status: "ACTIVE" },
    include: { salaryLines: true, salaryPayments: { orderBy: { paidOn: "desc" } } },
    orderBy: { name: "asc" },
  });
  const rows = await Promise.all(
    staff.map(async (s) => {
      const netFor = (month: string) =>
        s.salaryLines
          .filter((l) => !l.month || l.month === month)
          .reduce((t, l) => t + (l.kind === "EARNING" ? l.amount : -l.amount), s.monthlySalary);
      const months = monthsFrom(s.joinedOn ?? s.createdAt);
      const payable = months.reduce((t, m) => t + netFor(m), 0);
      const paid = s.salaryPayments.reduce((t, p) => t + p.amount, 0);
      // Months not fully paid yet, oldest first (payments count against the month they were recorded for).
      const unpaidMonths = months
        .map((m) => ({ month: m, owed: netFor(m) - s.salaryPayments.filter((p) => p.month === m).reduce((t, p) => t + p.amount, 0) }))
        .filter((x) => x.owed > 0);
      const last = s.salaryPayments[0];
      return {
        id: s.id,
        name: s.name,
        role: s.role,
        department: s.department,
        phone: s.phone,
        isTeaching: s.isTeaching,
        photoUrl: s.photoKey ? await signKey(s.photoKey) : null,
        monthlySalary: s.monthlySalary,
        thisMonthNet: netFor(ym(new Date())),
        joinedOn: (s.joinedOn ?? s.createdAt).toISOString(),
        months: months.length,
        payable,
        paid,
        due: payable - paid,
        unpaidMonths,
        lastPaid: last ? { amount: last.amount, paidOn: last.paidOn.toISOString(), month: last.month, mode: last.mode } : null,
      };
    }),
  );
  res.json(rows);
});

staffRouter.get("/:id", async (req, res) => {
  const s = await prisma.staff.findUnique({
    where: { id: req.params.id },
    include: {
      user: { select: { username: true, role: true, lastLogin: true, status: true } },
      classesAsTeacher: { include: { class: true } },
      salaryLines: { orderBy: { id: "asc" } },
      salaryPayments: { orderBy: [{ month: "desc" }, { paidOn: "desc" }] },
    },
  });
  if (!s) return res.status(404).json({ error: "Not found" });
  const pay = canSeePay(req);
  res.json({ ...(await view(s, pay)), salaryPayments: pay ? s.salaryPayments : [], salaryLines: pay ? s.salaryLines : [] });
});

// Whitelisted update. photoKey: S3 key from /uploads (null removes the photo).
staffRouter.put("/:id", async (req, res) => {
  const b = req.body as Record<string, any>;
  const data: Record<string, any> = {};
  for (const k of ["name", "role", "department", "phone", "email", "isTeaching", "gender", "status"]) if (b[k] !== undefined) data[k] = b[k];
  if (b.photoKey !== undefined) {
    if (b.photoKey !== null && !String(b.photoKey).startsWith("students/")) return res.status(400).json({ error: "Invalid photo" });
    data.photoKey = b.photoKey;
  }
  if (canSeePay(req)) {
    if (b.monthlySalary !== undefined) data.monthlySalary = Math.max(0, Math.round(Number(b.monthlySalary) || 0));
    if (b.joinedOn !== undefined) data.joinedOn = b.joinedOn ? new Date(b.joinedOn) : null;
  }
  const old = await prisma.staff.findUnique({ where: { id: req.params.id }, select: { photoKey: true } });
  const row = await prisma.staff.update({ where: { id: req.params.id }, data });
  if (b.isTeaching !== undefined) await assignEmployeeNo(row.id); // moved between teacher and staff → ID in the right series
  if (old?.photoKey && b.photoKey !== undefined && old.photoKey !== b.photoKey) await deleteKeys([old.photoKey]);
  res.json(await view(row, canSeePay(req)));
});

// Salary payments (admin/accountant only). Body: { month "YYYY-MM", amount, mode?, note?, paidOn? }
staffRouter.post("/:id/payments", async (req, res) => {
  if (!canSeePay(req)) return res.status(403).json({ error: "Forbidden for this role" });
  const { month, amount, mode, note, paidOn } = req.body as Record<string, any>;
  const amt = Math.round(Number(amount));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month)) || !(amt > 0)) return res.status(400).json({ error: "Month and a positive amount are required" });
  // The day the money was paid: today by default, or an earlier day (YYYY-MM-DD). Never a future day.
  let when: Date | undefined;
  if (paidOn) {
    const d = String(paidOn);
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(new Date(`${d}T12:00:00`).getTime())) return res.status(400).json({ error: "paidOn: Enter a valid payment date" });
    if (d > today) return res.status(400).json({ error: "paidOn: Payment date can't be in the future" });
    if (d < "2000-01-01") return res.status(400).json({ error: "paidOn: Payment date is too old" });
    when = new Date(`${d}T12:00:00`); // noon, so the day never shifts with the time zone
  }
  const row = await prisma.salaryPayment.create({
    data: { staffId: req.params.id, month, amount: amt, mode: mode || "Cash", note: note || null, ...(when ? { paidOn: when } : {}) },
  });
  res.status(201).json(row);
});

staffRouter.delete("/payments/:pid", async (req, res) => {
  if (!canSeePay(req)) return res.status(403).json({ error: "Forbidden for this role" });
  await prisma.salaryPayment.delete({ where: { id: req.params.pid } });
  res.status(204).send();
});

// Bonus / PF / etc. Body: { kind "EARNING"|"DEDUCTION", label, amount, month? ("YYYY-MM", omit = every month) }
staffRouter.post("/:id/lines", async (req, res) => {
  if (!canSeePay(req)) return res.status(403).json({ error: "Forbidden for this role" });
  const { kind, label, amount, month } = req.body as Record<string, any>;
  const amt = Math.round(Number(amount));
  if (!["EARNING", "DEDUCTION"].includes(kind) || !String(label ?? "").trim() || !(amt > 0)) return res.status(400).json({ error: "Type, name and a positive amount are required" });
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) return res.status(400).json({ error: "Invalid month" });
  res.status(201).json(await prisma.salaryLine.create({ data: { staffId: req.params.id, kind, label: String(label).trim().slice(0, 60), amount: amt, month: month || null } }));
});

staffRouter.delete("/lines/:lid", async (req, res) => {
  if (!canSeePay(req)) return res.status(403).json({ error: "Forbidden for this role" });
  await prisma.salaryLine.delete({ where: { id: req.params.lid } });
  res.status(204).send();
});

// New staff member: the same fields as the edit route, plus an Employee ID given here (never taken from the page).
staffRouter.post("/", async (req, res) => {
  const b = req.body as Record<string, any>;
  const name = String(b.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "name: Enter the name" });
  const data: Record<string, any> = { name, role: String(b.role ?? "").trim(), department: String(b.department ?? "").trim(), phone: String(b.phone ?? ""), email: String(b.email ?? "") };
  for (const k of ["isTeaching", "gender", "status"]) if (b[k] !== undefined) data[k] = b[k];
  if (canSeePay(req)) {
    if (b.monthlySalary !== undefined) data.monthlySalary = Math.max(0, Math.round(Number(b.monthlySalary) || 0));
    if (b.joinedOn) data.joinedOn = new Date(b.joinedOn);
  }
  const row = await prisma.staff.create({ data: data as any });
  await assignEmployeeNo(row.id);
  res.status(201).json(await view(row, canSeePay(req)));
});

staffRouter.use(crudRouter("staff")); // DELETE /:id
