import { Router } from "express";
import { prisma } from "../lib/prisma";
import { classMarksMap, setClassMarks } from "../lib/class-marks";

// Full marks 1-1000 and pass marks 0..full, whole numbers. Returns an error message, or null when fine.
function marksError(b: { fullMarks?: unknown; passMarks?: unknown }, cur?: { fullMarks: number; passMarks: number }) {
  const full = b.fullMarks === undefined ? cur?.fullMarks ?? 100 : b.fullMarks;
  const pass = b.passMarks === undefined ? cur?.passMarks ?? 33 : b.passMarks;
  if (!Number.isInteger(full) || (full as number) < 1 || (full as number) > 1000) return "fullMarks: Enter whole marks from 1 to 1000";
  if (!Number.isInteger(pass) || (pass as number) < 0 || (pass as number) > (full as number)) return "passMarks: Pass marks must be a whole number, not more than the full marks";
  return null;
}

type SubjectRow = { id: string; classes: { classId: string }[] } & Record<string, unknown>;
/** Adds each class link's own full / pass marks (null = the subject's own apply). */
async function withClassMarks<T extends SubjectRow>(rows: T[]) {
  const map = await classMarksMap();
  return rows.map((s) => ({
    ...s,
    classes: s.classes.map((c) => {
      const own = map.get(`${s.id}|${c.classId}`);
      return { ...c, fullMarks: own?.fullMarks ?? null, passMarks: own?.passMarks ?? null };
    }),
  }));
}

export const subjectsRouter = Router();

subjectsRouter.get("/", async (_req, res) => {
  const rows = await prisma.subject.findMany({ include: { classes: { include: { class: true } } } });
  res.json(await withClassMarks(rows));
});

subjectsRouter.post("/", async (req, res) => {
  const { classIds, ...data } = req.body as { classIds?: string[]; name: string; code: string; type?: string; fullMarks?: number; passMarks?: number };
  const bad = marksError(data);
  if (bad) return res.status(400).json({ error: bad });
  const row = await prisma.subject.create({
    data: { ...data, classes: { create: (classIds ?? []).map((classId) => ({ classId })) } } as any,
    include: { classes: { include: { class: true } } },
  });
  res.status(201).json((await withClassMarks([row]))[0]);
});

subjectsRouter.put("/:id", async (req, res) => {
  const id = req.params.id;
  const { classIds, ...data } = req.body as { classIds?: string[]; name?: string; code?: string; type?: string; fullMarks?: number; passMarks?: number };
  const cur = await prisma.subject.findUnique({ where: { id }, select: { fullMarks: true, passMarks: true, classes: { select: { classId: true } } } });
  if (!cur) return res.status(404).json({ error: "Not found" });
  const bad = marksError(data, cur);
  if (bad) return res.status(400).json({ error: bad });
  if (classIds) {
    // Only add the new classes and remove the dropped ones, so the classes kept keep their own full / pass marks.
    const had = new Set(cur.classes.map((c) => c.classId));
    const want = new Set(classIds);
    await prisma.$transaction([
      prisma.subjectClass.deleteMany({ where: { subjectId: id, classId: { in: [...had].filter((c) => !want.has(c)) } } }),
      prisma.subjectClass.createMany({ data: [...want].filter((c) => !had.has(c)).map((classId) => ({ subjectId: id, classId })), skipDuplicates: true }),
    ]);
  }
  const row = await prisma.subject.update({
    where: { id },
    data: data as any,
    include: { classes: { include: { class: true } } },
  });
  res.json((await withClassMarks([row]))[0]);
});

// One class's own full / pass marks for a subject. Body { fullMarks, passMarks }; both null = back to the subject's own.
subjectsRouter.put("/:id/classes/:classId/marks", async (req, res) => {
  const { id, classId } = req.params;
  const { fullMarks, passMarks } = req.body as { fullMarks: number | null; passMarks: number | null };
  const subject = await prisma.subject.findUnique({ where: { id }, select: { fullMarks: true, passMarks: true } });
  if (!subject) return res.status(404).json({ error: "Not found" });
  const reset = fullMarks == null && passMarks == null;
  if (!reset) {
    const bad = marksError({ fullMarks: fullMarks ?? subject.fullMarks, passMarks: passMarks ?? subject.passMarks });
    if (bad) return res.status(400).json({ error: bad });
  }
  const ok = await setClassMarks(id, classId, reset ? null : (fullMarks ?? subject.fullMarks), reset ? null : (passMarks ?? subject.passMarks));
  if (!ok) return res.status(404).json({ error: "This subject is not given to that class" });
  res.json({ subjectId: id, classId, fullMarks: reset ? null : (fullMarks ?? subject.fullMarks), passMarks: reset ? null : (passMarks ?? subject.passMarks) });
});

subjectsRouter.delete("/:id", async (req, res) => {
  await prisma.subject.delete({ where: { id: req.params.id } });
  res.status(204).send();
});
