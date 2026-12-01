/**
 * Who may do what. Three layers, in this order (see middleware/access.ts):
 *   1. the platform turns modules on or off for a school (School.modules),
 *   2. the school's admin may switch a module off for a role (RolePermission): it can only narrow, never widen,
 *   3. this table: read / write by role. DEFAULT DENY: a path that is not listed here is for ADMIN only.
 * All three use the same normalised first path segment (lower case), so "/Students" and "/students" are the same thing.
 */
export type Role = "ADMIN" | "ACCOUNTANT" | "TEACHER" | "RECEPTIONIST" | "PARENT";
export const ROLES: Role[] = ["ADMIN", "ACCOUNTANT", "TEACHER", "RECEPTIONIST", "PARENT"];

/**
 * What the platform can switch on or off for a school: MODULES made of SUB-MODULES. A sub-module is a group of sidebar pages
 * plus the API paths only it uses. `needs` lists sub-modules it can't work without (turning one on turns those on too).
 * Sub-modules with no paths only hide their pages; their data is served by paths that other parts of the app need as well.
 * Not listed anywhere = always on for every school: users, roles, uploads, students, classes, sections, subjects, school settings,
 * mark sheet / admit card formats and the Dashboard.
 */
export type SubModule = { key: string; label: string; hint: string; pages: string[]; paths: string[]; needs?: string[] };
export type ModuleDef = { key: string; label: string; hint: string; subs: SubModule[] };

export const CATALOG: ModuleDef[] = [
  {
    key: "students", label: "Student's Corner", hint: "Admissions, students, home work, leave",
    subs: [
      { key: "students.records", label: "Admissions & student list", hint: "New admission, students list and profiles", pages: ["/students-corner-new-admission", "/students-corner-students-list"], paths: [] },
      { key: "students.homework", label: "Home work", hint: "Set and view home work", pages: ["/students-corner-home-works"], paths: ["homework"] },
      { key: "students.applications", label: "Leave applications", hint: "Student leave requests", pages: ["/students-corner-applications"], paths: ["leave-applications"] },
    ],
  },
  {
    key: "attendance", label: "Attendance", hint: "Daily attendance and the card machine",
    subs: [
      { key: "attendance.records", label: "Live, roll call & reports", hint: "Today (live), roll call, reports, card machine", pages: ["/attendance-today-live", "/attendance-roll-call", "/attendance-reports"], paths: ["attendance", "device-admin"] },
      { key: "attendance.rollno", label: "Roll numbers", hint: "Give roll numbers per class and section", pages: ["/attendance-roll-numbers"], paths: [] },
    ],
  },
  {
    key: "exams", label: "Exam", hint: "Exams, marks and results",
    subs: [
      { key: "exams.setup", label: "Grade & exam setup", hint: "Grades and exams", pages: ["/exam-grade-setup", "/exam-exam-setup"], paths: ["exam-grades", "exam-setups"] },
      { key: "exams.allocation", label: "Teacher allocation", hint: "Which teacher takes which subject", pages: ["/exam-teacher-allocation"], paths: ["teacher-allocations"], needs: ["exams.setup"] },
      { key: "exams.routine", label: "Exam routine & admit cards", hint: "Timetable and admit card printing", pages: ["/exam-exam-routine", "/exam-admit-print"], paths: ["exam-routine"], needs: ["exams.setup"] },
      { key: "exams.marks", label: "Marks entry", hint: "Enter marks", pages: ["/exam-marks-entry"], paths: ["marks"], needs: ["exams.setup"] },
      { key: "exams.results", label: "Results & marksheets", hint: "View results, print or download marksheets", pages: ["/exam-result-view", "/exam-result-download"], paths: ["results"], needs: ["exams.marks"] },
    ],
  },
  {
    key: "fees", label: "Fees", hint: "Fee heads, bills and collection",
    subs: [
      { key: "fees.heads", label: "Fees management", hint: "Fee heads and amounts per class", pages: ["/fee-master-fees-management"], paths: ["fee-heads"] },
      { key: "fees.collection", label: "Student fees & collection", hint: "Bills, collecting payments, receipts, discounts", pages: ["/students-fees"], paths: ["fee-records"], needs: ["fees.heads"] },
      { key: "fees.annual", label: "Annual program & extra fees", hint: "Extra charges and monthly discounts", pages: ["/fee-master-additional-fees"], paths: ["additional-fees", "monthly-discounts"], needs: ["fees.collection"] },
    ],
  },
  {
    key: "hrms", label: "Employee Corner", hint: "Teachers, staff and salary",
    subs: [
      { key: "hrms.staff", label: "Teacher & staff lists", hint: "Employees and their details", pages: ["/hrms-teacher-list", "/hrms-staff-list"], paths: ["staff"] },
      { key: "hrms.dues", label: "Employee due (salary)", hint: "Pay and track salary", pages: ["/hrms-employee-due"], paths: [], needs: ["hrms.staff"] },
    ],
  },
  {
    key: "inventory", label: "Vendor & Inventory", hint: "Vendors, bills and stock",
    subs: [
      { key: "inventory.vendors", label: "Vendors & billing", hint: "Vendors, invoices, reports", pages: ["/billing-inventory-billing", "/billing-inventory-vendors", "/billing-inventory-report"], paths: ["invoices", "vendors"] },
      { key: "inventory.stock", label: "Inventory", hint: "Stock items and movements", pages: ["/billing-inventory-inventory"], paths: ["inventory"] },
    ],
  },
  {
    key: "accounting", label: "Accounting", hint: "Accounts and money in and out",
    subs: [
      { key: "accounting.accounts", label: "Accounts", hint: "Accounts and ledger entries", pages: ["/accounting-accounts"], paths: ["accounts", "ledger-entries"] },
      { key: "accounting.daybook", label: "Day book", hint: "Daily money book", pages: ["/accounting-day-book"], paths: ["day-book"] },
      { key: "accounting.income", label: "Income & expenses", hint: "Income and expenditure entries", pages: ["/accounting-income-expenditure"], paths: ["income-expenditure"] },
    ],
  },
  {
    key: "academics", label: "Master & Notices", hint: "Calendar, timetable and notices",
    subs: [
      { key: "academics.calendar", label: "Academic calendar", hint: "Holidays and events", pages: ["/master-academic-calendar"], paths: ["academic-calendar"] },
      { key: "academics.timetable", label: "Class timetable", hint: "Periods and weekly timetable", pages: ["/master-class-timetable"], paths: ["timetable", "periods"] },
      { key: "academics.notices", label: "Notices", hint: "Notices for students and parents", pages: ["/notice"], paths: ["notices"] },
    ],
  },
  {
    key: "whatsapp", label: "WhatsApp", hint: "Messages from the school's own number",
    subs: [{ key: "whatsapp.messages", label: "WhatsApp", hint: "Link a number, fee reminders, receipts, custom messages", pages: ["/whatsapp-management"], paths: ["whatsapp"] }],
  },
  {
    key: "settings", label: "Settings", hint: "School setup",
    subs: [
      { key: "settings.structure", label: "Class, section & subject setup", hint: "Classes, sections and subjects", pages: ["/settings-class-settings", "/settings-section-settings", "/settings-subject-setting"], paths: [] },
      { key: "settings.school", label: "School account & letterhead", hint: "Name, address, letterhead, late time", pages: ["/settings-account-setting"], paths: [] },
      { key: "settings.formats", label: "Mark sheet & admit card formats", hint: "Choose and preview the formats", pages: ["/settings-mark-sheet-format", "/settings-admit-card-format"], paths: [] },
    ],
  },
];

const SUB_LIST = CATALOG.flatMap((m) => m.subs.map((s) => ({ ...s, module: m.key })));
const SUB_BY_KEY = new Map(SUB_LIST.map((s) => [s.key, s]));
export const MODULE_KEYS = CATALOG.map((m) => m.key);
/** Every sub-module key: what a new school gets by default. */
export const ALL_MODULES = SUB_LIST.map((s) => s.key);
const PATH_SUB = new Map(SUB_LIST.flatMap((s) => s.paths.map((p) => [p, s.key] as const)));
/** The sub-module that owns an API path (first path segment), or null when the path is always on. */
export const moduleOf = (prefix: string): string | null => PATH_SUB.get(prefix) ?? null;
export const parentOf = (sub: string): string | null => SUB_BY_KEY.get(sub)?.module ?? null;
export const isKnownModule = (k: string) => SUB_BY_KEY.has(k) || MODULE_KEYS.includes(k);

/**
 * A school's stored list → the sub-modules that are really on. A whole-module name ("fees") means all its sub-modules (how
 * schools were stored before sub-modules existed); a sub-module key counts for itself; whatever a chosen sub-module needs is added.
 */
export function expandModules(list: readonly string[] | null | undefined): string[] {
  const on = new Set<string>();
  for (const k of list ?? []) {
    if (SUB_BY_KEY.has(k)) on.add(k);
    else for (const s of SUB_LIST) if (s.module === k) on.add(s.key);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const k of [...on]) for (const n of SUB_BY_KEY.get(k)?.needs ?? []) if (!on.has(n)) (on.add(n), (grew = true));
  }
  return ALL_MODULES.filter((k) => on.has(k)); // catalog order
}

/** Sidebar pages to hide: those of sub-modules that are off for the school, or switched off for this role (keys may be sub-modules or whole modules). */
export function disabledPages(enabled: readonly string[], roleOff?: ReadonlySet<string>): string[] {
  const on = new Set(enabled);
  return SUB_LIST.filter((s) => !on.has(s.key) || roleOff?.has(s.key) || roleOff?.has(s.module)).flatMap((s) => s.pages);
}

const STAFF: Role[] = ["ADMIN", "ACCOUNTANT", "TEACHER", "RECEPTIONIST"]; // every login that works at the school
const A: Role[] = ["ADMIN"];
const AC: Role[] = ["ADMIN", "ACCOUNTANT"];
const ACR: Role[] = ["ADMIN", "ACCOUNTANT", "RECEPTIONIST"];
const AT: Role[] = ["ADMIN", "TEACHER"];
const ATR: Role[] = ["ADMIN", "TEACHER", "RECEPTIONIST"];
const AR: Role[] = ["ADMIN", "RECEPTIONIST"];

export const POLICY: Record<string, { read: Role[]; write: Role[] }> = {
  users: { read: [...STAFF, "PARENT"], write: STAFF }, // /users/me for everyone; the rest is checked in the users routes (full admin only)
  uploads: { read: STAFF, write: STAFF },
  whatsapp: { read: A, write: A },
  students: { read: STAFF, write: AR },
  "leave-applications": { read: ATR, write: ATR },
  staff: { read: STAFF, write: AC },
  attendance: { read: STAFF, write: ATR },
  "device-admin": { read: A, write: A },
  "exam-setups": { read: STAFF, write: A },
  "exam-grades": { read: STAFF, write: A },
  "teacher-allocations": { read: STAFF, write: A },
  "exam-routine": { read: STAFF, write: A },
  marks: { read: AT, write: AT },
  results: { read: ATR, write: AT },
  "fee-heads": { read: ACR, write: AC },
  "fee-records": { read: ACR, write: ACR },
  "additional-fees": { read: ACR, write: AC },
  "monthly-discounts": { read: ACR, write: AC },
  accounts: { read: AC, write: AC },
  "day-book": { read: AC, write: AC },
  "ledger-entries": { read: AC, write: AC },
  "income-expenditure": { read: AC, write: AC },
  invoices: { read: AC, write: AC },
  vendors: { read: AC, write: AC },
  inventory: { read: AC, write: AC },
  classes: { read: STAFF, write: A },
  sections: { read: STAFF, write: A },
  subjects: { read: STAFF, write: A },
  timetable: { read: STAFF, write: A },
  periods: { read: STAFF, write: A },
  "academic-calendar": { read: STAFF, write: A },
  homework: { read: ATR, write: AT },
  notices: { read: STAFF, write: AR },
  "school-settings": { read: STAFF, write: A },
  "format-templates": { read: STAFF, write: A },
};

/** The first path segment, decoded and lower-cased: the key every layer looks up. */
export function normPrefix(path: string): string {
  let p = path;
  try {
    p = decodeURIComponent(path);
  } catch {
    /* keep the raw path */
  }
  return p.toLowerCase().split("/").filter(Boolean)[0] ?? "";
}

const READ = new Set(["GET", "HEAD", "OPTIONS"]);
/** Default deny: a path with no entry is for ADMIN only. */
export function allowed(role: Role, method: string, prefix: string): boolean {
  const rule = POLICY[prefix];
  if (!rule) return role === "ADMIN";
  return (READ.has(method.toUpperCase()) ? rule.read : rule.write).includes(role);
}
