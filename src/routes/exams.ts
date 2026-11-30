import { Router } from "express";
import { prisma } from "../lib/prisma";
import { crudRouter } from "../lib/crud";
import { classMarksMap, effectiveMarks } from "../lib/class-marks";

export const examSetupRouter = crudRouter("examSetup", { orderBy: { startDate: "desc" }, dateFields: ["startDate", "endDate"] });
export const examGradeRouter = crudRouter("examGrade");
export const teacherAllocationRouter = crudRouter("teacherAllocation", {
  include: { exam: true, subject: true, class: true, teacher: true },
});

export const examRoutineRouter = Router();
examRoutineRouter.get("/", async (req, res) => {
  const { examId, classId } = req.query as Record<string, string | undefined>;
  const rows = await prisma.examTimetableRow.findMany({
    where: { examId: examId || undefined, classId: classId || undefined },
    include: { exam: true, class: true, subject: true },
    orderBy: { date: "asc" },
  });
  res.json(rows);
});
examRoutineRouter.post("/", async (req, res) => {
  const { date, ...rest } = req.body;
  const row = await prisma.examTimetableRow.create({ data: { ...rest, date: new Date(date) }, include: { exam: true, class: true, subject: true } });
  res.status(201).json(row);
});
examRoutineRouter.put("/:id", async (req, res) => {
  const { date, ...rest } = req.body;
  const row = await prisma.examTimetableRow.update({
    where: { id: req.params.id },
    data: { ...rest, date: date ? new Date(date) : undefined },
    include: { exam: true, class: true, subject: true },
  });
  res.json(row);
});
examRoutineRouter.post("/:id/publish", async (req, res) => {
  const { published } = req.body as { published: boolean };
  const row = await prisma.examTimetableRow.update({ where: { id: req.params.id }, data: { published } });
  res.json(row);
});
examRoutineRouter.delete("/:id", async (req, res) => {
  await prisma.examTimetableRow.delete({ where: { id: req.params.id } });
  res.status(204).send();
});

export const marksRouter = Router();
// GET /marks?examId=&classId=&sectionId=  -> roster with marks filled in where present
marksRouter.get("/", async (req, res) => {
  const { examId, studentId } = req.query as Record<string, string | undefined>;
  const rows = await prisma.mark.findMany({
    where: { examId: examId || undefined, studentId: studentId || undefined },
    include: { subject: true, student: true },
  });
  // Each mark also carries the pass marks that apply to it: the student's class's own, else the subject's.
  const map = await classMarksMap();
  res.json(rows.map((m) => ({ ...m, passMarks: effectiveMarks(map, m.subject, m.student.classId).passMarks })));
});
// Bulk upsert: body { studentId, examId, marks: [{ subjectId, obtained, fullMarks }] }
marksRouter.post("/", async (req, res) => {
  const { studentId, examId, marks } = req.body as {
    studentId: string;
    examId: string;
    marks: { subjectId: string; obtained: number; fullMarks?: number }[];
  };
  // Each mark is kept within its full marks, and the full marks stored with the mark come from the subject — or, when the
  // student's class has its own full marks for that subject (Subject Setting), from the class.
  const subs = await prisma.subject.findMany({ where: { id: { in: marks.map((m) => m.subjectId) } }, select: { id: true, fullMarks: true, passMarks: true } });
  const student = await prisma.student.findUnique({ where: { id: studentId }, select: { classId: true } });
  const map = await classMarksMap();
  const fullOf = new Map(subs.map((x) => [x.id, effectiveMarks(map, x, student?.classId).fullMarks]));
  for (const m of marks) {
    const full = fullOf.get(m.subjectId);
    if (full == null) return res.status(400).json({ error: "subjectId: Subject not found" });
    if (!Number.isInteger(m.obtained) || m.obtained < 0 || m.obtained > full) return res.status(400).json({ error: `obtained: Marks must be a whole number from 0 to ${full}` });
  }
  const rows = await prisma.$transaction(
    marks.map((m) =>
      prisma.mark.upsert({
        where: { studentId_examId_subjectId: { studentId, examId, subjectId: m.subjectId } },
        update: { obtained: m.obtained, fullMarks: fullOf.get(m.subjectId)! },
        create: { studentId, examId, subjectId: m.subjectId, obtained: m.obtained, fullMarks: fullOf.get(m.subjectId)! },
      }),
    ),
  );
  res.json(rows);
});

export const resultsRouter = Router();
resultsRouter.get("/", async (req, res) => {
  const { examId, classId, studentId } = req.query as Record<string, string | undefined>;
  const rows = await prisma.result.findMany({
    where: { examId: examId || undefined, studentId: studentId || undefined, student: classId ? { classId } : undefined },
    include: { student: { include: { class: true, section: true } }, exam: true },
  });
  res.json(rows);
});
// Compute + publish results for every student with marks recorded for this exam.
resultsRouter.post("/publish", async (req, res) => {
  const { examId } = req.body as { examId: string };
  const grades = await prisma.examGrade.findMany({ orderBy: { minPercent: "desc" } });
  const marks = await prisma.mark.findMany({ where: { examId }, include: { subject: { select: { id: true, fullMarks: true, passMarks: true } }, student: { select: { classId: true } } } });
  const classMarks = await classMarksMap();
  const byStudent = new Map<string, typeof marks>();
  for (const m of marks) byStudent.set(m.studentId, [...(byStudent.get(m.studentId) ?? []), m]);

  const rows = await prisma.$transaction(
    [...byStudent.entries()].map(([studentId, studentMarks]) => {
      const totalMarks = studentMarks.reduce((s, m) => s + m.fullMarks, 0);
      const obtainedMarks = studentMarks.reduce((s, m) => s + m.obtained, 0);
      const percentage = totalMarks === 0 ? 0 : (obtainedMarks / totalMarks) * 100;
      const grade = grades.find((g) => percentage >= g.minPercent && percentage <= g.maxPercent)?.grade ?? "-";
      // Pass = every subject at or above its pass marks (the class's own for that subject, else the subject's).
      const result = studentMarks.every((m) => m.obtained >= effectiveMarks(classMarks, m.subject, m.student.classId).passMarks) ? "PASS" : "FAIL";
      return prisma.result.upsert({
        where: { studentId_examId: { studentId, examId } },
        update: { totalMarks, obtainedMarks, percentage, grade, result, publishedAt: new Date() },
        create: { studentId, examId, totalMarks, obtainedMarks, percentage, grade, result },
      });
    }),
  );
  res.json(rows);
});
