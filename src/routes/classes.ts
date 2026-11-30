import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";

export const classesRouter = Router();

const nameSchema = z
  .string()
  .trim()
  .min(1, "Class name is required")
  .max(30, "Class name must be 30 characters or fewer")
  .regex(/^[A-Za-z0-9][A-Za-z0-9 .'-]*$/, "Use letters, numbers and spaces only");

const bad = (res: any, error: string, status = 400) => res.status(status).json({ error });

const duplicate = (name: string, excludeId?: string) =>
  prisma.class.findFirst({ where: { name: { equals: name, mode: "insensitive" }, id: excludeId ? { not: excludeId } : undefined } });

classesRouter.get("/", async (_req, res) => {
  res.json(await prisma.class.findMany({ orderBy: { order: "asc" } }));
});

// What deleting this class would take with it (shown in the delete confirmation). Students are never deleted with a class.
classesRouter.get("/:id/usage", async (req, res) => {
  const classId = req.params.id;
  const [students, sections, subjects, feeHeads, timetableSlots, teacherAllocations, examRoutine, homework] = await Promise.all([
    prisma.student.count({ where: { classId } }),
    prisma.section.count({ where: { classId } }),
    prisma.subjectClass.count({ where: { classId } }),
    prisma.feeHeadClass.count({ where: { classId } }),
    prisma.timetableSlot.count({ where: { classId } }),
    prisma.teacherAllocation.count({ where: { classId } }),
    prisma.examTimetableRow.count({ where: { classId } }),
    prisma.homework.count({ where: { classId } }),
  ]);
  res.json({ students, sections, subjects, feeHeads, timetableSlots, teacherAllocations, examRoutine, homework });
});

classesRouter.get("/:id", async (req, res) => {
  const row = await prisma.class.findUnique({ where: { id: req.params.id } });
  if (!row) return bad(res, "Not found", 404);
  res.json(row);
});

classesRouter.post("/", async (req, res) => {
  const parsed = nameSchema.safeParse(req.body?.name);
  if (!parsed.success) return bad(res, parsed.error.issues[0].message);
  if (await duplicate(parsed.data)) return bad(res, `"${parsed.data}" already exists`, 409);
  const last = await prisma.class.aggregate({ _max: { order: true } });
  // A new class starts with Section A, so it shows up straight away everywhere a class and section are picked
  // (admission, timetable, marks entry, attendance …). More sections can be added in Section Settings.
  const row = await prisma.class.create({
    data: { name: parsed.data, order: (last._max.order ?? 0) + 1, sections: { create: { name: "A" } } },
  });
  res.status(201).json(row);
});

// Rename and/or move to another position. Moving onto a taken position swaps the two classes.
classesRouter.put("/:id", async (req, res) => {
  const id = req.params.id;
  const current = await prisma.class.findUnique({ where: { id } });
  if (!current) return bad(res, "Not found", 404);

  let name = current.name;
  if (current.name === "Coaching" && req.body?.name !== undefined && req.body.name !== current.name) return bad(res, "The Coaching class is built in and cannot be renamed", 409);
  if (req.body?.name !== undefined) {
    const parsed = nameSchema.safeParse(req.body.name);
    if (!parsed.success) return bad(res, parsed.error.issues[0].message);
    if (await duplicate(parsed.data, id)) return bad(res, `"${parsed.data}" already exists`, 409);
    name = parsed.data;
  }

  const order = req.body?.order === undefined ? current.order : Number(req.body.order);
  if (!Number.isInteger(order) || order < 1) return bad(res, "Order must be a whole number, 1 or more");

  const row = await prisma.$transaction(async (tx) => {
    if (order !== current.order) {
      const other = await tx.class.findUnique({ where: { order } });
      if (other) {
        // order is unique: park the current class on a free slot while the other one moves in.
        const max = await tx.class.aggregate({ _max: { order: true } });
        await tx.class.update({ where: { id }, data: { order: (max._max.order ?? 0) + 1 } });
        await tx.class.update({ where: { id: other.id }, data: { order: current.order } });
      }
    }
    return tx.class.update({ where: { id }, data: { name, order } });
  });
  res.json(row);
});

classesRouter.delete("/:id", async (req, res) => {
  const id = req.params.id;
  if ((await prisma.class.findUnique({ where: { id } }))?.name === "Coaching") return bad(res, "The Coaching class is built in and cannot be deleted", 409);
  // Students are never deleted with a class: they must be moved to another class (or removed) first.
  const students = await prisma.student.count({ where: { classId: id } });
  if (students) return bad(res, `Cannot delete: ${students} student(s) are in this class. Move them to another class first.`, 409);
  try {
    // Everything that only belongs to this class goes with it, so it disappears from every page at once:
    // teacher allocations, exam routine and homework here; its sections, timetable, subject links and fee-head links
    // are removed by the database (cascade) when the class row is deleted.
    await prisma.$transaction([
      prisma.teacherAllocation.deleteMany({ where: { classId: id } }),
      prisma.examTimetableRow.deleteMany({ where: { classId: id } }),
      prisma.homework.deleteMany({ where: { classId: id } }),
      prisma.class.delete({ where: { id } }),
    ]);
  } catch (e: any) {
    if (e?.code === "P2025") return bad(res, "Not found", 404);
    if (e?.code === "P2003") return bad(res, "Cannot delete: some other record still uses this class", 409);
    throw e;
  }
  res.status(204).send();
});
