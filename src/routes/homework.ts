import { Router } from "express";
import { prisma } from "../lib/prisma";

export const homeworkRouter = Router();

homeworkRouter.get("/", async (req, res) => {
  const { classId, sectionId, status } = req.query as Record<string, string | undefined>;
  const rows = await prisma.homework.findMany({
    where: { classId: classId || undefined, sectionId: sectionId || undefined, status: (status as any) || undefined },
    include: { class: true, section: true, subject: true, teacher: true, questions: { orderBy: { order: "asc" } } },
    orderBy: { assignedOn: "desc" },
  });
  res.json(rows);
});

homeworkRouter.post("/", async (req, res) => {
  const { questions, assignedOn, dueOn, ...data } = req.body as { questions: string[]; assignedOn: string; dueOn: string; [k: string]: any };
  const row = await prisma.homework.create({
    data: {
      ...data,
      assignedOn: new Date(assignedOn),
      dueOn: new Date(dueOn),
      questions: { create: questions.map((text, order) => ({ text, order })) },
    } as any,
    include: { questions: true },
  });
  res.status(201).json(row);
});

homeworkRouter.put("/:id", async (req, res) => {
  const { questions, assignedOn, dueOn, ...data } = req.body as { questions?: string[]; assignedOn?: string; dueOn?: string; [k: string]: any };
  if (questions) {
    await prisma.homeworkQuestion.deleteMany({ where: { homeworkId: req.params.id } });
  }
  const row = await prisma.homework.update({
    where: { id: req.params.id },
    data: {
      ...data,
      assignedOn: assignedOn ? new Date(assignedOn) : undefined,
      dueOn: dueOn ? new Date(dueOn) : undefined,
      questions: questions ? { create: questions.map((text, order) => ({ text, order })) } : undefined,
    } as any,
    include: { questions: { orderBy: { order: "asc" } } },
  });
  res.json(row);
});

homeworkRouter.delete("/:id", async (req, res) => {
  await prisma.homework.delete({ where: { id: req.params.id } });
  res.status(204).send();
});
