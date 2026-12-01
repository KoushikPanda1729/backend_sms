import express from "express";
import cors from "cors";
import "express-async-errors";
import { requireAuth } from "./middleware/auth";
import { accessGate } from "./middleware/access";
import { audit } from "./middleware/audit";
import { trackUsage } from "./lib/usage";
import { allowedOrigin } from "./lib/auth-core";
import { superRouter } from "./routes/super";
import { supportRouter } from "./routes/support";
import { rolesRouter } from "./routes/roles";
import { crudRouter } from "./lib/crud";
import { prisma } from "./lib/prisma";
import { authRouter, usersRouter } from "./routes/auth";
import { studentsRouter } from "./routes/students";
import { attendanceRouter } from "./routes/attendance";
import { feesRouter, feeHeadsRouter } from "./routes/fees";
import { homeworkRouter } from "./routes/homework";
import {
  examSetupRouter,
  examGradeRouter,
  teacherAllocationRouter,
  examRoutineRouter,
  marksRouter,
  resultsRouter,
} from "./routes/exams";
import { timetableRouter, periodsRouter } from "./routes/timetable";
import { subjectsRouter } from "./routes/subjects";
import { accountsRouter } from "./routes/accounts";
import { dayBookRouter } from "./routes/day-book";
import { incomeExpenditureRouter } from "./routes/income-expenditure";
import { invoicesRouter } from "./routes/invoices";
import { vendorsRouter } from "./routes/vendors";
import { inventoryRouter } from "./routes/inventory";
import { schoolSettingsRouter } from "./routes/settings";
import { staffRouter } from "./routes/staff";
import { localFilesRouter, uploadsRouter } from "./routes/uploads";
import { classesRouter } from "./routes/classes";
import { deviceRouter, deviceAdminRouter } from "./routes/device";
import { whatsappRouter } from "./routes/whatsapp";

export function createApp() {
  const app = express();
  if (process.env.TRUST_PROXY) app.set("trust proxy", /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY === "true" ? true : process.env.TRUST_PROXY);
  // Browsers may call from the web app's own address(es) only (CORS_ORIGINS); requests with no Origin (the mobile app, curl) pass.
  app.use(cors({ origin: (origin, cb) => cb(null, !origin || allowedOrigin(origin)), credentials: true }));
  // A browser request that changes data and comes from another website is refused, even if CORS were misconfigured.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !allowedOrigin(origin)) return void res.status(403).json({ error: "Request from an unknown website" });
    next();
  });
  // WhatsApp messages with a PDF attached (receipt, marksheet…) arrive as base64 JSON: allow a bigger body on that one route
  // only, and only for a logged-in user. Registered first so the default 100 KB parser below leaves it alone.
  app.use("/whatsapp/send-student", requireAuth, express.json({ limit: "15mb" }));
  // A school's logo and login picture arrive as data inside JSON: a bigger body on that one path.
  app.use(/^\/super\/schools\/[^/]+\/branding\/?$/i, express.json({ limit: "2mb" }));
  app.use(express.json());

  app.get("/health", (_req, res) => res.json({ ok: true }));

  // Public.
  app.use("/auth", authRouter);
  app.use("/support", supportRouter); // contact support: open to a locked school's signed-in people
  app.use("/super", superRouter); // the platform admin: its own login and token
  app.use("/device", deviceRouter); // the attendance machine; has its own key check
  app.use("/files", localFilesRouter); // photos saved on this computer when there are no AWS keys (see routes/uploads)

  // Everything below requires a valid token.
  app.use(requireAuth); // token + live session + active school + active user; the rest of the request runs inside that school
  app.use(accessGate); // parent allowlist, platform modules, per-role modules, then the read/write policy (default deny)
  app.use(trackUsage); // counts per school and module, for the platform admin's Insights page
  app.use(audit); // deletes and changes to users, permissions, settings and money go in the school's audit trail

  app.use("/users", usersRouter);
  app.use("/roles", rolesRouter);
  app.use("/uploads", uploadsRouter);
  app.use("/whatsapp", whatsappRouter);

  // Core academic structure (small reference tables).
  app.use("/classes", classesRouter);
  app.use("/sections", crudRouter("section", { include: { class: true, classTeacher: true } }));
  app.use("/subjects", subjectsRouter);
  app.use("/staff", staffRouter);

  // People.
  app.use("/students", studentsRouter);

  // Attendance.
  app.use("/attendance", attendanceRouter);

  // Exams.
  app.use("/exam-setups", examSetupRouter);
  app.use("/exam-grades", examGradeRouter);
  app.use("/teacher-allocations", teacherAllocationRouter);
  app.use("/exam-routine", examRoutineRouter);
  app.use("/marks", marksRouter);
  app.use("/results", resultsRouter);

  // Fees.
  app.use("/fee-heads", feeHeadsRouter);
  app.use("/fee-records", feesRouter);
  // A charge that is already on a bill can't be edited or deleted (the bill holds its own copy of the amount).
  app.use("/additional-fees/:id", async (req, res, next) => {
    if (req.method === "PUT" || req.method === "DELETE") {
      const row = await prisma.additionalFee.findUnique({ where: { id: req.params.id }, select: { feeRecordId: true } });
      if (row?.feeRecordId) return res.status(409).json({ error: "This charge is already on a bill, so it can't be changed. Delete that bill first." });
    }
    next();
  });
  app.use("/additional-fees", crudRouter("additionalFee", { include: { student: true, feeRecord: { select: { receiptNo: true } } }, dateFields: ["appliedOn"] }));
  app.use("/monthly-discounts", crudRouter("monthlyDiscount", { include: { student: true } }));

  // Notices / Homework / Leave.
  app.use("/notices", crudRouter("notice", { orderBy: { date: "desc" }, dateFields: ["date"] }));
  app.use("/homework", homeworkRouter);
  app.use("/leave-applications", crudRouter("leaveApplication", { include: { student: { include: { class: true, section: true } } }, dateFields: ["fromDate", "toDate"] }));

  // Calendar / Timetable.
  app.use("/academic-calendar", crudRouter("academicCalendarDay", { orderBy: { date: "asc" }, dateFields: ["date"] }));
  app.use("/timetable", timetableRouter);
  app.use("/periods", periodsRouter);

  // Accounting / Billing.
  app.use("/accounts", accountsRouter);
  app.use("/day-book", dayBookRouter);
  app.use("/ledger-entries", crudRouter("ledgerEntry", { include: { account: true }, orderBy: { date: "desc" }, dateFields: ["date"] }));
  app.use("/income-expenditure", incomeExpenditureRouter);
  app.use("/invoices", invoicesRouter);
  app.use("/vendors", vendorsRouter);
  app.use("/inventory", inventoryRouter);

  // Settings.
  app.use("/school-settings", schoolSettingsRouter);
  app.use("/device-admin", deviceAdminRouter);
  app.use("/format-templates", crudRouter("formatTemplate"));

  // Support.

  // Catch-all error handler — keeps a bad request from crashing the process.
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.code !== "P2025") console.error(err); // "record not found" is an ordinary 404, not worth a stack trace
    if (err?.type === "entity.too.large" || err?.status === 413) return res.status(413).json({ error: "File is too large (the limit is 10 MB)" });
    if (err?.status === 400) return res.status(400).json({ error: err.message });
    if (err?.code === "P2025") return res.status(404).json({ error: "Record not found" });
    if (typeof err?.code === "string" && err.code.startsWith("P2")) return res.status(400).json({ error: "Invalid request data" });
    if (err?.name === "PrismaClientValidationError") return res.status(400).json({ error: "Invalid request data" });
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
