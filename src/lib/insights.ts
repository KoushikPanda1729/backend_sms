import { platformDb, schemaOf } from "./registry";
import { listSchools, today } from "./schools";
import { CATALOG, expandModules } from "./policy";
import { flushUsage } from "./usage";
import { whatsappStateOf } from "./whatsapp";

/** Records people have created, per feature: shows what schools really use, including from before usage was counted. */
const RECORDS: [table: string, label: string, module: string][] = [
  ["Student", "Students", "students"],
  ["StudentDocument", "Student documents", "students"],
  ["AttendanceRecord", "Attendance marks", "attendance"],
  ["Mark", "Exam marks", "exams"],
  ["Result", "Published results", "exams"],
  ["FeeRecord", "Fee bills", "fees"],
  ["FeePayment", "Fee payments", "fees"],
  ["SalaryPayment", "Salary payments", "hrms"],
  ["Homework", "Home work", "students"],
  ["LeaveApplication", "Leave applications", "students"],
  ["TimetableSlot", "Timetable periods", "academics"],
  ["Notice", "Notices", "academics"],
  ["Invoice", "Vendor invoices", "inventory"],
  ["InventoryMovement", "Stock movements", "inventory"],
  ["LedgerEntry", "Ledger entries", "accounting"],
  ["IncomeExpenseEntry", "Income and expense entries", "accounting"],
];
const q = <T>(sql: string, ...p: unknown[]) => platformDb().$queryRawUnsafe<T[]>(sql, ...p);

export async function insights(days: number) {
  await flushUsage();
  const since = new Date(Date.parse(`${today()}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const schools = await listSchools();

  const [usage, daily, roles, active, money, since0] = await Promise.all([
    q<{ schoolId: string; module: string; reads: number; writes: number; errors: number; ms: number }>(
      `SELECT "schoolId", module, sum(reads)::int reads, sum(writes)::int writes, sum(errors)::int errors, sum(ms)::float8 ms FROM public."Usage" WHERE day >= $1 GROUP BY 1,2`, since),
    q<{ day: string; reads: number; writes: number }>(`SELECT day, sum(reads)::int reads, sum(writes)::int writes FROM public."Usage" WHERE day >= $1 GROUP BY 1`, since),
    q<{ role: string; requests: number; writes: number }>(`SELECT role, sum(reads + writes)::int requests, sum(writes)::int writes FROM public."Usage" WHERE day >= $1 GROUP BY 1 ORDER BY 2 DESC`, since),
    // A session is renewed while the app is open, so its last renewal says when that person was last using it.
    q<{ schoolId: string; users: number; week: number; last: Date }>(
      `SELECT "schoolId", count(DISTINCT "userId")::int users, count(DISTINCT "userId") FILTER (WHERE "expiresAt" - interval '30 days' > now() - interval '7 days')::int week, max("expiresAt" - interval '30 days') last
       FROM public."Session" WHERE kind = 'TENANT' AND "impersonatedBy" IS NULL AND "expiresAt" - interval '30 days' > now() - ($1 || ' days')::interval GROUP BY 1`, String(days)),
    q<{ schoolId: string; billed: number; received: number }>(
      `SELECT s.id "schoolId", coalesce((SELECT sum(amount) FROM public."Charge" c WHERE c."schoolId" = s.id), 0)::int billed,
       coalesce((SELECT sum(amount) FROM public."Payment" p WHERE p."schoolId" = s.id), 0)::int received FROM public."School" s`),
    q<{ day: string | null }>(`SELECT min(day) AS "day" FROM public."Usage"`),
  ]);

  const records = new Map<string, number[]>(); // schoolId -> a count per RECORDS entry
  const sizes = new Map<string, number>();
  for (const s of schools) {
    const schema = schemaOf(s.code);
    const [row] = await q<Record<string, number>>(`SELECT ${RECORDS.map(([t], i) => `(SELECT count(*)::int FROM ${schema}."${t}") c${i}`).join(", ")}`);
    records.set(s.id, RECORDS.map((_, i) => row[`c${i}`]));
    const [size] = await q<{ b: number }>(`SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0)::float8 b FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${schema}' AND c.relkind = 'r'`);
    sizes.set(s.id, size.b);
  }

  const sum = <T>(rows: T[], f: (r: T) => number) => rows.reduce((n, r) => n + f(r), 0);
  const enabled = schools.map((s) => new Set(expandModules(s.modules)));
  const modules = CATALOG.flatMap((m) =>
    m.subs.map((sub) => {
      const rows = usage.filter((u) => u.module === sub.key);
      return {
        key: sub.key, label: sub.label, module: m.label,
        measured: sub.paths.length > 0 || sub.key === "students.records" || sub.key.startsWith("settings."),
        enabledIn: enabled.filter((e) => e.has(sub.key)).length,
        usedBy: rows.length,
        reads: sum(rows, (r) => r.reads), writes: sum(rows, (r) => r.writes), errors: sum(rows, (r) => r.errors),
        avgMs: rows.length ? Math.round(sum(rows, (r) => r.ms) / Math.max(1, sum(rows, (r) => r.reads + r.writes))) : 0,
      };
    }),
  );

  const perSchool = schools.map((s) => {
    const rows = usage.filter((u) => u.schoolId === s.id);
    const a = active.find((x) => x.schoolId === s.id);
    const m = money.find((x) => x.schoolId === s.id);
    const top = [...rows].sort((x, y) => y.writes - x.writes || y.reads - x.reads)[0];
    const counts = records.get(s.id)!;
    return {
      code: s.code, name: s.name, status: s.status, plan: s.plan,
      students: counts[0], records: sum(counts, (n) => n), dbBytes: sizes.get(s.id)!,
      activeUsers: a?.users ?? 0, activeWeek: a?.week ?? 0, lastActive: a?.last ?? null,
      requests: sum(rows, (r) => r.reads + r.writes), writes: sum(rows, (r) => r.writes),
      topModule: modules.find((x) => x.key === top?.module)?.label ?? null,
      whatsapp: whatsappStateOf(s.code).status === "connected",
      billed: m?.billed ?? 0, received: m?.received ?? 0,
    };
  });

  const dayList = Array.from({ length: days }, (_, i) => new Date(Date.parse(`${since}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
  return {
    days,
    trackedSince: since0[0]?.day ?? null,
    modules,
    schools: perSchool,
    roles,
    daily: dayList.map((label) => {
      const d = daily.find((x) => x.day === label);
      return { label, value: (d?.reads ?? 0) + (d?.writes ?? 0), writes: d?.writes ?? 0 };
    }),
    records: RECORDS.map(([, label, module], i) => ({ label, module: CATALOG.find((m) => m.key === module)?.label ?? module, total: sum([...records.values()], (c) => c[i]), schools: [...records.values()].filter((c) => c[i] > 0).length })),
  };
}
