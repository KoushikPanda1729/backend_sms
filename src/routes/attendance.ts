import { Router } from "express";
import { AttendanceStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { applyEdit } from "../lib/attendance-edit";
import { signKey } from "./uploads";

export const attendanceRouter = Router();

// GET /attendance?studentId=&classId=&sectionId=&from=&to=
attendanceRouter.get("/", async (req, res) => {
  const { studentId, classId, sectionId, from, to, withPhoto } = req.query as Record<string, string | undefined>;
  const rows = await prisma.attendanceRecord.findMany({
    where: {
      studentId: studentId || undefined,
      date: from || to ? { gte: from ? new Date(from) : undefined, lte: to ? new Date(to) : undefined } : undefined,
      student: classId || sectionId ? { classId: classId || undefined, sectionId: sectionId || undefined } : undefined,
    },
    include: { student: true },
    orderBy: { date: "desc" },
  });
  if (withPhoto !== "1") return res.json(rows);
  // Today (Live): each row also gets the student's photo as a short-lived link (the bucket is private).
  const photos = await prisma.studentDocument.findMany({
    where: { label: "Student Photo", studentId: { in: [...new Set(rows.map((r) => r.studentId))] } },
    select: { studentId: true, fileUrl: true },
  });
  const keyOf = new Map(photos.map((p) => [p.studentId, p.fileUrl]));
  res.json(
    await Promise.all(
      rows.map(async (r) => {
        const key = keyOf.get(r.studentId);
        return { ...r, photoUrl: key?.startsWith("students/") ? await signKey(key) : null };
      }),
    ),
  );
});

// Roll call: bulk upsert attendance for a class/section on one date.
// body: { date, entries: [{ studentId, status, note? }] }
attendanceRouter.post("/roll-call", async (req, res) => {
  const { date, entries } = req.body as { date: string; entries: { studentId: string; status: string; note?: string }[] };
  if (!date || !Array.isArray(entries)) return res.status(400).json({ error: "date and entries[] required" });

  const results = await prisma.$transaction(
    entries.map((e) =>
      prisma.attendanceRecord.upsert({
        where: { studentId_date: { studentId: e.studentId, date: new Date(date) } },
        update: { status: e.status as any, note: e.note },
        create: { studentId: e.studentId, date: new Date(date), status: e.status as any, note: e.note },
      }),
    ),
  );
  res.json(results);
});

// Single-cell edit (e.g. Student Calendar view).
attendanceRouter.put("/mark", async (req, res) => {
  const { studentId, date, status, note } = req.body as { studentId: string; date: string; status: string; note?: string };
  if (!studentId || !date || !status) return res.status(400).json({ error: "studentId, date, status required" });

  const row = await prisma.attendanceRecord.upsert({
    where: { studentId_date: { studentId, date: new Date(date) } },
    update: { status: status as any, note },
    create: { studentId, date: new Date(date), status: status as any, note },
  });
  res.json(row);
});

// Admin correction of one record: { status?, checkInTime?, checkOutTime?, note? } (a blank time clears it).
// Declared after /mark so "mark" is never taken for an id.
attendanceRouter.put("/:id", async (req, res) => {
  const rec = await prisma.attendanceRecord.findUnique({ where: { id: req.params.id } });
  if (!rec) return res.status(404).json({ error: "Not found" });
  const out = applyEdit(rec, req.body ?? {});
  if ("error" in out) return res.status(400).json({ error: out.error });
  const row = await prisma.attendanceRecord.update({ where: { id: rec.id }, data: { ...out.data, status: out.data.status as AttendanceStatus }, include: { student: true } });
  res.json(row);
});

// Remove a wrong record (the student can tap again, or be marked in Roll Call).
attendanceRouter.delete("/:id", async (req, res) => {
  await prisma.attendanceRecord.delete({ where: { id: req.params.id } }); // a missing id -> 404 via the error handler
  res.status(204).send();
});

// Class summary for a single date.
attendanceRouter.get("/summary", async (req, res) => {
  const { classId, sectionId, date } = req.query as Record<string, string | undefined>;
  if (!classId || !date) return res.status(400).json({ error: "classId and date required" });

  const students = await prisma.student.findMany({ where: { classId, sectionId: sectionId || undefined, status: "ACTIVE" } });
  const records = await prisma.attendanceRecord.findMany({
    where: { date: new Date(date), studentId: { in: students.map((s) => s.id) } },
  });
  const byStudent = new Map(records.map((r) => [r.studentId, r]));

  const rows = students.map((s) => ({ student: s, record: byStudent.get(s.id) ?? null }));
  const counts = { PRESENT: 0, ABSENT: 0, LEAVE: 0, HALF_DAY: 0, HOLIDAY: 0, LATE: 0, UNMARKED: 0 };
  for (const r of rows) {
    if (r.record) counts[r.record.status]++;
    else counts.UNMARKED++;
  }
  res.json({ rows, counts, total: students.length });
});
