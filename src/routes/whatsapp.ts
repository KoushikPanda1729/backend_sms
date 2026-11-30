import { Router } from "express";
import { z } from "zod";
import { requireRole, requireSection } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { connectWhatsApp, logoutWhatsApp, reconnectWhatsApp, whatsappState } from "../lib/whatsapp";
import { withComputed } from "./fees";
import { enqueue, report, room, toWhatsAppNumber } from "../lib/whatsapp-send";

// Admins with full access, or a login that was given the WhatsApp Management page.
export const whatsappRouter = Router();

// Fee reminder for one student, sent from the student's Fees tab: any admin, no need for the WhatsApp page.
// Registered before the section check below. The text is the same layout as the "Fee reminder" template on the page.
const LIMIT_TEXT = "limits: 50 an hour, 150 a day, 4000 a month";
const LIMIT_MSG = `The sending limit is reached (${LIMIT_TEXT}). Try again later.`;
const RULE = "______________________";
const FEE_REMINDER = [
  "🏫 *{school}*", RULE, "", "{greeting}, *{guardian}*.", "Here is an update about your ward *{name}*", "{ward_details}", RULE, "",
  "🔔 *FEE DUE*", "{fee_dues}", "*Total due: {fee_due}*", "_Kindly pay at the earliest. Please ignore if already paid._", RULE, "",
  "🧾 *PAYMENTS RECEIVED*", "{payments}", "_Thank you for the payment._", RULE, "",
  "Thank you for your trust 🙏", "*{school}* — Office", "📞 {school_phone}",
].join("\n");

whatsappRouter.post("/fee-reminder/:studentId", requireRole("ADMIN"), async (req, res) => {
  if (whatsappState().status !== "connected") return res.status(400).json({ error: "WhatsApp is not connected. Ask an admin to connect it in WhatsApp Management." });
  const [p] = await studentRecipients(req.params.studentId);
  if (!p) return res.status(404).json({ error: "Student not found" });
  if (!p.phone) return res.status(400).json({ error: "This student has no valid guardian WhatsApp number" });
  if (!p.due) return res.status(400).json({ error: "No fee is due for this student" });
  const common = await commonVars();
  if (!room()) return res.status(400).json({ error: LIMIT_MSG });
  enqueue([{ audience: "STUDENT", name: p.name, phone: p.phone, text: fill(FEE_REMINDER, { ...common, ...p.vars }) }]);
  res.json({ queued: 1, phone: p.phone });
});

// One message to one student's guardian, from a Fees / Marksheet / Admit card page, optionally with a PDF attached
// (receipt, fee statement, marksheet, admit card). The page sends the text with {name}, {guardian}… still in it; they are
// filled in here from the student's record. Any admin, same as the fee reminder above.
const oneBody = z.object({
  studentId: z.string().min(1),
  message: z.string().trim().min(1, "Type a message").max(3000, "The message is too long (3000 characters at most)"),
  fileName: z.string().max(120).optional(),
  fileBase64: z.string().max(14_000_000, "The file is too big").optional(),
});

// The same text with the student's details filled in, so the page can show exactly what the guardian will read.
whatsappRouter.post("/preview-student", requireRole("ADMIN"), async (req, res) => {
  const r = z.object({ studentId: z.string().min(1), message: z.string().max(3000) }).safeParse(req.body);
  if (!r.success) return res.status(400).json({ error: "Bad request" });
  const [p] = await studentRecipients(r.data.studentId);
  if (!p) return res.status(404).json({ error: "Student not found" });
  res.json({ text: fill(r.data.message, { ...(await commonVars()), ...p.vars }), phone: p.phone, guardian: p.vars.guardian });
});

whatsappRouter.post("/send-student", requireRole("ADMIN"), async (req, res) => {
  const r = oneBody.safeParse(req.body);
  if (!r.success) return res.status(400).json({ error: r.error.issues[0].message });
  if (whatsappState().status !== "connected") return res.status(400).json({ error: "WhatsApp is not connected. Ask an admin to connect it in WhatsApp Management." });
  const { studentId, message, fileName, fileBase64 } = r.data;

  let file: { data: Buffer; name: string; mime: string } | undefined;
  if (fileBase64) {
    const data = Buffer.from(fileBase64, "base64");
    if (data.subarray(0, 4).toString() !== "%PDF") return res.status(400).json({ error: "The attachment must be a PDF" });
    const base = (fileName ?? "document").replace(/\.pdf$/i, "").replace(/[^\w .()-]/g, "_").trim() || "document";
    file = { data, name: `${base}.pdf`, mime: "application/pdf" };
  }

  const [p] = await studentRecipients(studentId);
  if (!p) return res.status(404).json({ error: "Student not found" });
  if (!p.phone) return res.status(400).json({ error: "This student has no valid guardian WhatsApp number" });
  const common = await commonVars();
  if (!room()) return res.status(400).json({ error: LIMIT_MSG });
  enqueue([{ audience: "STUDENT", name: p.name, phone: p.phone, text: fill(message, { ...common, ...p.vars }), file }]);
  res.json({ queued: 1, phone: p.phone });
});

whatsappRouter.use(requireSection("WhatsApp Management"));

// { status: "disconnected" | "connecting" | "qr" | "connected", qr: data-URL image or null, phone, name, error }
whatsappRouter.get("/status", (_req, res) => res.json(whatsappState()));
whatsappRouter.post("/connect", async (_req, res) => res.json(await connectWhatsApp()));
whatsappRouter.post("/reconnect", async (_req, res) => res.json(await reconnectWhatsApp()));
whatsappRouter.delete("/", async (_req, res) => res.json(await logoutWhatsApp()));

// Sent counts for the limits table, totals and the latest messages for the Report.
whatsappRouter.get("/report", async (_req, res) => {
  const settings = await prisma.schoolSettings.findFirst({ select: { schoolName: true } });
  res.json({ ...report(), schoolName: settings?.schoolName ?? "" });
});

type Recipient = {
  id: string;
  name: string;
  phone: string | null;
  className?: string;
  section?: string;
  detail: string;
  due?: number; // students: fee still to pay, in rupees
  vars: Record<string, string>;
};

const IST = "Asia/Kolkata";
const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: IST });
const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;

/** "Good morning" / "Good afternoon" / "Good evening", by the time in India. */
function greeting() {
  const h = Number(new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: IST })) % 24;
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

/** {school}, {school_phone}, {date} and {greeting}: the same for everyone in one send. */
async function commonVars() {
  const s = await prisma.schoolSettings.findFirst({ select: { schoolName: true, phone: true } });
  return { school: s?.schoolName ?? "", school_phone: s?.phone ?? "", date: day(new Date()), greeting: greeting() };
}

const STATUS_WORD: Record<string, string> = { OVERDUE: "Overdue", PARTIAL: "Part paid", DUE: "Due" };

async function studentRecipients(id?: string): Promise<Recipient[]> {
  const rows = await prisma.student.findMany({
    where: { status: "ACTIVE", ...(id ? { id } : {}) },
    select: {
      id: true,
      name: true,
      admissionNo: true,
      rollNo: true,
      guardianName: true,
      guardianPhone: true,
      alternatePhone: true,
      class: { select: { name: true, order: true } },
      section: { select: { name: true } },
      feeRecords: { include: { items: true, payments: true }, orderBy: { dueDate: "asc" } },
    },
    orderBy: [{ class: { order: "asc" } }, { section: { name: "asc" } }, { rollNo: "asc" }, { name: "asc" }],
  });
  return rows.map((s) => {
    const bills = s.feeRecords.map(withComputed);
    const open = bills.filter((b) => b.due > 0);
    const due = open.reduce((sum, b) => sum + b.due, 0);
    // One line per unpaid bill, oldest first, with what it is for underneath.
    const dues = open
      .map((b) => `🔸 ${day(b.dueDate)} · *${rupees(b.due)}* (${STATUS_WORD[b.status] ?? "Due"})\n      ${b.items.map((i) => i.label).join(", ")}`)
      .join("\n");
    // The latest three payments, newest first.
    const payments = bills
      .flatMap((b) => b.payments)
      .sort((x, y) => y.paidOn.getTime() - x.paidOn.getTime())
      .slice(0, 3)
      .map((p) => `✅ ${day(p.paidOn)} · *${rupees(p.amount)}* (${p.paymentMode})\n      Receipt No. ${p.receiptNo}`)
      .join("\n");
    const ward = `${s.class.name} - ${s.section.name} · Adm. No. ${s.admissionNo}${s.rollNo ? ` · Roll ${s.rollNo}` : ""}`;
    return {
      id: s.id,
      name: s.name,
      phone: toWhatsAppNumber(s.guardianPhone) ?? toWhatsAppNumber(s.alternatePhone),
      className: s.class.name,
      section: s.section.name,
      detail: `${s.class.name} - ${s.section.name}${s.rollNo ? ` · Roll ${s.rollNo}` : ""}`,
      due,
      vars: {
        name: s.name,
        class: s.class.name,
        section: s.section.name,
        roll: s.rollNo ? String(s.rollNo) : "",
        guardian: s.guardianName || "Parent",
        admission_no: s.admissionNo,
        ward_details: ward,
        fee_due: rupees(due),
        fee_dues: dues || "No dues pending ✅",
        payments: payments || "No payments yet.",
      },
    };
  });
}

async function teacherRecipients(): Promise<Recipient[]> {
  const rows = await prisma.staff.findMany({
    where: { status: "ACTIVE", isTeaching: true },
    select: { id: true, name: true, role: true, department: true, phone: true, employeeNo: true },
    orderBy: { name: "asc" },
  });
  return rows.map((t) => ({
    id: t.id,
    name: t.name,
    phone: toWhatsAppNumber(t.phone),
    detail: [t.role, t.department].filter(Boolean).join(" · "),
    vars: { name: t.name, designation: t.role, department: t.department, employee_no: t.employeeNo },
  }));
}

const recipients = (audience: string) => (audience === "TEACHER" ? teacherRecipients() : studentRecipients());

// Active students (sent to the guardian's number) or active teachers, with the number WhatsApp will use
// and the values for {name}, {class}, … (the page shows a preview with them).
whatsappRouter.get("/recipients", async (req, res) => {
  const [list, common] = await Promise.all([recipients(String(req.query.audience ?? "STUDENT")), commonVars()]);
  res.json(list.map((p) => ({ ...p, vars: { ...common, ...p.vars } })));
});

/** Fills {name}, {class}, … for one person, plus {school} and {date}. Unknown {words} are left as typed. */
function fill(text: string, vars: Record<string, string>) {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k] : m));
}

const sendBody = z.object({
  audience: z.enum(["STUDENT", "TEACHER"]),
  ids: z.array(z.string()).min(1, "Choose at least one person").max(500),
  message: z.string().trim().min(1, "Type a message").max(4000, "The message is too long (4000 characters at most)"),
});

// Queues the message for each chosen person; they go out in the background within the sending limits.
whatsappRouter.post("/send", async (req, res) => {
  const r = sendBody.safeParse(req.body);
  if (!r.success) return res.status(400).json({ error: r.error.issues[0].message });
  if (whatsappState().status !== "connected") return res.status(400).json({ error: "Connect WhatsApp first" });
  const { audience, ids, message } = r.data;

  const chosen = new Set(ids);
  const people = (await recipients(audience)).filter((p) => chosen.has(p.id));
  const withPhone = people.filter((p) => p.phone);
  const common = await commonVars();
  const left = room(); // checked right before queuing (no await in between), so two requests can't both slip past the limit
  if (withPhone.length > left)
    return res.status(400).json({ error: left ? `Only ${left} more message(s) can be sent right now (${LIMIT_TEXT}). Choose fewer people, or try again later.` : LIMIT_MSG });
  enqueue(withPhone.map((p) => ({ audience, name: p.name, phone: p.phone!, text: fill(message, { ...common, ...p.vars }) })));
  res.json({ queued: withPhone.length, skipped: people.filter((p) => !p.phone).map((p) => p.name) });
});
