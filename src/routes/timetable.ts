import { Router } from "express";
import { prisma } from "../lib/prisma";

export const timetableRouter = Router();

// Class XI / XII streams that can have their own timetable; "" = common to the whole section.
const STREAMS = ["", "Science", "Arts", "Commerce", "Others"];

// Optional ?stream= picks one stream's timetable ("" or left out with a class = every row of that section).
timetableRouter.get("/", async (req, res) => {
  const { classId, sectionId, teacherId, stream } = req.query as Record<string, string | undefined>;
  const rows = await prisma.timetableSlot.findMany({
    where: { classId: classId || undefined, sectionId: sectionId || undefined, teacherId: teacherId || undefined, stream: stream === undefined ? undefined : stream },
    include: { subject: true, teacher: true, period: true },
    orderBy: [{ dayOfWeek: "asc" }, { period: { order: "asc" } }],
  });
  res.json(rows);
});

// Upsert one slot (classId, sectionId, stream, dayOfWeek, periodId) -> subject/teacher, or isTiffin = this period is the break.
timetableRouter.put("/slot", async (req, res) => {
  const { classId, sectionId, dayOfWeek, periodId, stream = "", isTiffin = false } = req.body as {
    classId: string;
    sectionId: string;
    stream?: string;
    dayOfWeek: string;
    periodId: string;
    subjectId?: string | null;
    teacherId?: string | null;
    isTiffin?: boolean;
  };
  // A tiffin period has no subject or teacher.
  const subjectId = isTiffin ? null : req.body.subjectId;
  const teacherId = isTiffin ? null : req.body.teacherId;
  if (!STREAMS.includes(stream)) return res.status(400).json({ error: "stream: Must be Science, Arts, Commerce, Others or empty" });
  const row = await prisma.timetableSlot.upsert({
    where: { classId_sectionId_stream_dayOfWeek_periodId: { classId, sectionId, stream, dayOfWeek: dayOfWeek as any, periodId } },
    update: { subjectId, teacherId, isTiffin: !!isTiffin },
    create: { classId, sectionId, stream, dayOfWeek: dayOfWeek as any, periodId, subjectId, teacherId, isTiffin: !!isTiffin },
    include: { subject: true, teacher: true, period: true },
  });
  res.json(row);
});

// Clear a whole timetable: every subject / tiffin of one class-section. Optional ?stream= limits it to one
// Class XI / XII stream ("" = the common rows); left out, every stream of that section is cleared.
timetableRouter.delete("/", async (req, res) => {
  const { classId, sectionId, stream } = req.query as Record<string, string | undefined>;
  if (!classId || !sectionId) return res.status(400).json({ error: "classId and sectionId are required" });
  if (stream !== undefined && !STREAMS.includes(stream)) return res.status(400).json({ error: "stream: Must be Science, Arts, Commerce, Others or empty" });
  const { count } = await prisma.timetableSlot.deleteMany({ where: { classId, sectionId, stream } });
  res.json({ deleted: count });
});

export const periodsRouter = Router();
periodsRouter.get("/", async (_req, res) => {
  res.json(await prisma.period.findMany({ orderBy: { order: "asc" } }));
});
periodsRouter.post("/", async (req, res) => {
  res.status(201).json(await prisma.period.create({ data: req.body }));
});
periodsRouter.put("/:id", async (req, res) => {
  res.json(await prisma.period.update({ where: { id: req.params.id }, data: req.body }));
});
// Delete every period (and tiffin) — their timetable entries go with them, for every class.
periodsRouter.delete("/", async (_req, res) => {
  const [slots, periods] = await prisma.$transaction([prisma.timetableSlot.deleteMany({}), prisma.period.deleteMany({})]);
  res.json({ periods: periods.count, slots: slots.count });
});
periodsRouter.delete("/:id", async (req, res) => {
  await prisma.period.delete({ where: { id: req.params.id } });
  res.status(204).send();
});
