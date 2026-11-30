import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { listUnknown } from "../lib/rfid";
import { ADMISSION_PREFIX, admissionNoAt, admissionPosOf } from "../lib/admission-no";
import { deleteKeys, signKey } from "./uploads";

// Attach a short-lived signed URL to each stored document (bucket is private).
// Old rows that only hold a file name (no "students/" key) get no url.
async function withDocUrls<T extends { documents: { fileUrl: string }[] }>(s: T) {
  const documents = await Promise.all(
    // A failed signature (e.g. no AWS credentials on this machine) leaves that link empty instead of failing the whole list.
    s.documents.map(async (d) => ({
      ...d,
      url: d.fileUrl.startsWith("students/") ? await signKey(d.fileUrl).catch(() => null) : null,
    })),
  );
  return { ...s, documents };
}

export const studentsRouter = Router();

// System class that holds coaching-only (COACHING_ONLY) students and the Coaching fee heads.
export const COACHING_CLASS = "Coaching";
const ADMISSION_COUNTER_KEY = "ALL"; // AdmissionCounter row holding the whole school's count for a year

const nameRe = /^[A-Za-z][A-Za-z .'-]{1,59}$/;
const digits = (v: string) => v.replace(/\D/g, "");
const optional = <T extends z.ZodTypeAny>(t: T) => t.nullish().or(z.literal(""));
// Accepts "+91 98765 43210" style input too (strips the country code).
const tenDigits = (v: string) => digits(v).replace(/^91(?=\d{10}$)/, "");
const mobile = z.string().refine((v) => /^[6-9]\d{9}$/.test(tenDigits(v)), "Enter a valid 10-digit mobile number");
const placeRe = /^[A-Za-z0-9 ,.'-]{1,80}$/;
const place = (label: string) => z.string().trim().regex(placeRe, `Enter a valid ${label}`);
const pinCode = z.string().refine((v) => /^\d{6}$/.test(v), "PIN code must be 6 digits");

const studentSchema = z.object({
  name: z.string().trim().regex(nameRe, "Enter a valid student name"),
  admissionNo: optional(z.string().trim().min(1).max(30)),
  session: z.string().regex(/^\d{4}$/, "Session must be a 4-digit year").optional(),
  gender: optional(z.enum(["MALE", "FEMALE"])), // unset on a quick admission, filled in later
  studentType: z.enum(["DAY_SCHOLAR", "HOSTELER", "HALF_HOSTELER", "COACHING_ONLY"]).optional(),
  status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  inCoaching: z.boolean().optional(),
  dob: optional(z.string().refine((v) => {
    const t = new Date(v).getTime();
    const age = (Date.now() - t) / (365.25 * 24 * 3600 * 1000);
    return !Number.isNaN(t) && t <= Date.now() && age >= 2 && age <= 25;
  }, "Student age must be between 2 and 25 years")),
  guardianName: optional(z.string().trim().regex(nameRe, "Enter a valid guardian name")),
  guardianRelation: optional(z.string().trim().regex(nameRe, "Enter a valid relation")),
  guardianPhone: mobile,
  guardianEmail: optional(z.string().trim().email("Enter a valid email address")),
  motherName: optional(z.string().trim().regex(nameRe, "Enter a valid mother's name")),
  fatherName: optional(z.string().trim().regex(nameRe, "Enter a valid father's name")),
  bloodGroup: optional(z.enum(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"], { message: "Choose a blood group from the list" })),
  religion: optional(z.string().trim().max(40, "Religion is too long")),
  caste: optional(z.string().trim().max(60, "Caste is too long")),
  stream: optional(z.enum(["Science", "Arts", "Commerce", "Others"], { message: "Choose Science, Arts, Commerce or Others" })),
  penNo: optional(z.string().trim().regex(/^\d{11}$/, "PEN must be exactly 11 digits")),
  udiseNo: optional(z.string().trim().regex(/^[A-Za-z0-9]{5,20}$/, "U-DISE number: letters and digits only, 5 to 20 characters")),
  aadharNumber: optional(z.string().refine((v) => /^[2-9]\d{11}$/.test(digits(v)), "Aadhar must be exactly 12 digits")),
  alternatePhone: optional(mobile),

  permanentVillage: optional(place("village")),
  permanentPostOffice: optional(place("post office")),
  permanentPinCode: optional(pinCode),
  permanentPanchayet: optional(place("panchayet")),
  permanentBlockMunicipal: optional(place("block/municipal")),
  permanentPoliceStation: optional(place("police station")),
  permanentDistrict: optional(place("district")),
  permanentState: optional(place("state")),
  permanentContactNo: optional(z.string().max(15)),

  currentVillage: optional(place("village")),
  currentPostOffice: optional(place("post office")),
  currentPinCode: optional(pinCode),
  currentPanchayet: optional(place("panchayet")),
  currentBlockMunicipal: optional(place("block/municipal")),
  currentPoliceStation: optional(place("police station")),
  currentDistrict: optional(place("district")),
  currentState: optional(place("state")),
  currentContactNo: optional(z.string().max(15)),

  previousSchool: optional(z.string().max(100)),
  rfidNo: optional(z.string().trim().regex(/^\d{6,20}$/, "Card number must be 6 to 20 digits")),
  transferredOn: optional(z.string()),
  transferReason: optional(z.string().trim().max(200)),
  quickAdmission: z.boolean().optional(),
  standingDiscountPercent: z.number().int("Discount must be a whole number").min(0).max(100).nullish(),
  standingDiscountReason: optional(z.string().trim().max(200)),
}).passthrough();

// POST needs the core fields; PUT is a partial update.
function validate(body: unknown, partial: boolean) {
  const r = (partial ? studentSchema.partial() : studentSchema).safeParse(body);
  const b = body as { standingDiscountPercent?: number | null; standingDiscountReason?: string | null };
  if (r.success && (b.standingDiscountPercent ?? 0) > 0 && !b.standingDiscountReason?.trim())
    return "standingDiscountReason: Give a reason for the standing discount";
  return r.success ? null : `${r.error.issues[0].path.join(".")}: ${r.error.issues[0].message}`;
}

// A card can belong to one student only. A blank card number is stored as "no card" (never as an empty text).
async function checkCard(data: { rfidNo?: string | null }, exceptId?: string) {
  if (data.rfidNo === undefined) return null;
  if (!data.rfidNo) {
    data.rfidNo = null;
    return null;
  }
  const other = await prisma.student.findFirst({ where: { rfidNo: data.rfidNo, id: exceptId ? { not: exceptId } : undefined }, select: { name: true } });
  return other ? `rfidNo: This card already belongs to ${other.name}` : null;
}

// Keeps studentType, class and inCoaching consistent. `existing` is the saved row on update.
async function applyTypeRules(
  data: { studentType?: string; classId?: string; inCoaching?: boolean },
  existing?: { studentType: string; classId: string },
) {
  const coaching = await prisma.class.findUnique({ where: { name: COACHING_CLASS } });
  const type = data.studentType ?? existing?.studentType ?? "DAY_SCHOLAR";
  const classId = data.classId ?? existing?.classId;
  if (type === "COACHING_ONLY" && (!coaching || classId !== coaching.id)) return "studentType: Coaching Only students belong to the Coaching class";
  if (type !== "COACHING_ONLY" && coaching && classId === coaching.id) return "classId: Only Coaching Only students can be in the Coaching class";
  if (type === "HOSTELER" || type === "COACHING_ONLY") data.inCoaching = true; // always have coaching; day / half hostelers choose
  return null;
}

studentsRouter.get("/", async (req, res) => {
  const { classId, sectionId, status } = req.query as { classId?: string; sectionId?: string; status?: string };
  const rows = await prisma.student.findMany({
    where: {
      classId: classId || undefined,
      sectionId: sectionId || undefined,
      status: (status as "ACTIVE" | "INACTIVE") || undefined,
    },
    include: { class: true, section: true, documents: true },
    orderBy: { name: "asc" },
  });
  res.json(await Promise.all(rows.map(withDocUrls)));
});

// Body: { classId, sectionId, rolls: [{ id, rollNo: number | null }] } — saves a whole class-section at once.
studentsRouter.put("/roll-numbers", async (req, res) => {
  const r = z
    .object({
      classId: z.string(),
      sectionId: z.string(),
      rolls: z.array(z.object({ id: z.string(), rollNo: z.number().int().min(1).max(999).nullable() })).max(500),
    })
    .safeParse(req.body);
  if (!r.success) return res.status(400).json({ error: "Roll numbers must be whole numbers from 1 to 999" });
  const { classId, sectionId, rolls } = r.data;
  const used = rolls.flatMap((x) => (x.rollNo == null ? [] : [x.rollNo]));
  if (new Set(used).size !== used.length) return res.status(400).json({ error: "Two students have the same roll number" });
  const ids = rolls.map((x) => x.id);
  if ((await prisma.student.count({ where: { id: { in: ids }, classId, sectionId } })) !== ids.length)
    return res.status(400).json({ error: "Some students are not in this class and section" });
  // Clear first so numbers can be swapped without tripping the unique index.
  await prisma.$transaction([
    prisma.student.updateMany({ where: { id: { in: ids } }, data: { rollNo: null } }),
    ...rolls.filter((x) => x.rollNo != null).map((x) => prisma.student.update({ where: { id: x.id }, data: { rollNo: x.rollNo } })),
  ]);
  res.json({ ok: true });
});

// Cards tapped on the machine that no student owns yet, newest first (to assign a card by tapping it).
studentsRouter.get("/rfid/unknown", (_req, res) => res.json(listUnknown()));

studentsRouter.get("/:id", async (req, res) => {
  const row = await prisma.student.findUnique({
    where: { id: req.params.id },
    include: { class: true, section: true, documents: true },
  });
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(await withDocUrls(row));
});

studentsRouter.post("/", async (req, res) => {
  const bad = validate(req.body, false);
  if (bad) return res.status(400).json({ error: bad });
  const { documents, dob, ...data } = req.body;
  const typeErr = await applyTypeRules(data);
  if (typeErr) return res.status(400).json({ error: typeErr });
  const cardErr = await checkCard(data);
  if (cardErr) return res.status(400).json({ error: cardErr });
  if (data.standingDiscountPercent == null) delete data.standingDiscountPercent;
  const row = await prisma.$transaction(async (tx) => {
    // No admissionNo sent -> next number in the school's running sequence, e.g. AAAY26AI26 (see lib/admission-no.ts).
    if (!data.admissionNo) {
      if (!(await tx.class.findUnique({ where: { id: data.classId } }))) throw Object.assign(new Error("classId: Class not found"), { status: 400 });
      const year = /^\d{4}$/.test(data.session) ? Number(data.session) : new Date().getFullYear();
      await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(4242)) AS l`; // one admission at a time
      const counter = await tx.admissionCounter.findUnique({ where: { year_classId: { year, classId: ADMISSION_COUNTER_KEY } } });
      // First use in a year: carry on from the highest number already in the table (e.g. imported students).
      let pos = counter?.last;
      if (pos == null) {
        const top = await tx.student.findFirst({
          where: { admissionNo: { startsWith: `${ADMISSION_PREFIX}${String(year % 100).padStart(2, "0")}` } },
          orderBy: { admissionNo: "desc" },
          select: { admissionNo: true },
        });
        pos = (top && admissionPosOf(top.admissionNo, year)) || 0;
      }
      do pos += 1;
      while (await tx.student.findUnique({ where: { admissionNo: admissionNoAt(year, pos) }, select: { id: true } }));
      await tx.admissionCounter.upsert({
        where: { year_classId: { year, classId: ADMISSION_COUNTER_KEY } },
        create: { year, classId: ADMISSION_COUNTER_KEY, last: pos },
        update: { last: pos },
      });
      data.admissionNo = admissionNoAt(year, pos);
    }
    // Quick admission picks a class but no section yet — drop into that class's first section.
    if (!data.sectionId) {
      const section = await tx.section.findFirst({ where: { classId: data.classId }, orderBy: { name: "asc" } });
      if (!section) throw Object.assign(new Error("sectionId: This class has no section to admit into yet"), { status: 400 });
      data.sectionId = section.id;
    }
    return tx.student.create({
      data: { ...data, dob: dob ? new Date(dob) : undefined, documents: documents ? { create: documents } : undefined },
      include: { class: true, section: true, documents: true },
    });
  });
  res.status(201).json(await withDocUrls(row));
});

studentsRouter.put("/:id", async (req, res) => {
  const bad = validate(req.body, true);
  if (bad) return res.status(400).json({ error: bad });
  // The admission number is permanent once issued.
  const { documents, dob, admissionNo: _ignored, ...data } = req.body;
  const cardErr = await checkCard(data, req.params.id);
  if (cardErr) return res.status(400).json({ error: cardErr });
  if (data.standingDiscountPercent == null) delete data.standingDiscountPercent;
  // A new class/section starts without a roll number (the old one belongs to the old group).
  const before = await prisma.student.findUnique({ where: { id: req.params.id }, select: { classId: true, sectionId: true, studentType: true } });
  if (before && (data.studentType !== undefined || data.classId !== undefined || data.inCoaching !== undefined)) {
    const typeErr = await applyTypeRules(data, before);
    if (typeErr) return res.status(400).json({ error: typeErr });
  }
  if (before && ((data.classId && data.classId !== before.classId) || (data.sectionId && data.sectionId !== before.sectionId))) data.rollNo = null;
  const row = await prisma.student.update({
    where: { id: req.params.id },
    data: { ...data, dob: dob ? new Date(dob) : undefined },
    include: { class: true, section: true, documents: true },
  });
  res.json(await withDocUrls(row));
});

const DOC_LABELS = ["Student Photo", "Birth Certificate", "Guardian ID Proof (Aadhar / Voter ID)", "Transfer Certificate"];
const docSchema = z.object({
  label: z.enum(DOC_LABELS as [string, ...string[]]),
  fileUrl: z.string().startsWith("students/"),
  sizeKb: z.number().int().min(0).max(20000),
});

// Add or replace one of a student's documents (matched by label). The old S3 file is removed afterwards.
studentsRouter.put("/:id/documents", async (req, res) => {
  const parsed = docSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: `${parsed.error.issues[0].path.join(".")}: ${parsed.error.issues[0].message}` });
  const { label, fileUrl, sizeKb } = parsed.data;

  const student = await prisma.student.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!student) return res.status(404).json({ error: "Not found" });

  const old = await prisma.studentDocument.findFirst({ where: { studentId: student.id, label } });
  const doc = old
    ? await prisma.studentDocument.update({ where: { id: old.id }, data: { fileUrl, sizeKb } })
    : await prisma.studentDocument.create({ data: { studentId: student.id, label, fileUrl, sizeKb } });
  if (old && old.fileUrl !== fileUrl) await deleteKeys([old.fileUrl]).catch((e) => console.error("S3 cleanup failed", e));
  res.json({ ...doc, url: await signKey(fileUrl) });
});

// Remove one of a student's documents for good: the file in S3 first (so a failure leaves the record and can be retried), then the record.
studentsRouter.delete("/:id/documents", async (req, res) => {
  const label = z.enum(DOC_LABELS as [string, ...string[]]).safeParse(req.query.label);
  if (!label.success) return res.status(400).json({ error: "label: Unknown document" });
  const doc = await prisma.studentDocument.findFirst({ where: { studentId: req.params.id, label: label.data } });
  if (!doc) return res.status(404).json({ error: "That document is not on file" });
  try {
    await deleteKeys([doc.fileUrl]);
  } catch (e) {
    console.error("S3 delete failed", e);
    return res.status(502).json({ error: "Could not remove the file from storage. Nothing was deleted, please try again." });
  }
  await prisma.studentDocument.delete({ where: { id: doc.id } });
  res.status(204).send();
});

studentsRouter.delete("/:id", async (req, res) => {
  const docs = await prisma.studentDocument.findMany({ where: { studentId: req.params.id } });
  await prisma.student.delete({ where: { id: req.params.id } });
  // Best effort: the student is already gone, so a failed S3 cleanup must not fail the request.
  await deleteKeys(docs.map((d) => d.fileUrl)).catch((e) => console.error("S3 cleanup failed", e));
  res.status(204).send();
});
