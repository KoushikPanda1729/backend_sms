import { Router } from "express";
import { prisma } from "../lib/prisma";

export const schoolSettingsRouter = Router();

// udiseCode is read and written with plain SQL, so saving works whether or not the Prisma client has been regenerated
// since the column was added (an unknown field in the Prisma update would make the whole save fail).
async function readUdise(): Promise<string> {
  const rows = await prisma.$queryRaw<{ udiseCode: string | null }[]>`SELECT "udiseCode" FROM "SchoolSettings" WHERE "id" = 'singleton'`;
  return rows[0]?.udiseCode ?? "";
}

schoolSettingsRouter.get("/", async (_req, res) => {
  const row = await prisma.schoolSettings.upsert({
    where: { id: "singleton" },
    update: {},
    create: { id: "singleton" },
  });
  res.json({ ...row, udiseCode: await readUdise() });
});

schoolSettingsRouter.put("/", async (req, res) => {
  const { udiseCode, ...rest } = (req.body ?? {}) as Record<string, unknown> & { udiseCode?: unknown };
  const row = await prisma.schoolSettings.upsert({
    where: { id: "singleton" },
    update: rest,
    create: { id: "singleton", ...rest },
  });
  if (udiseCode !== undefined) {
    const code = String(udiseCode ?? "").trim().slice(0, 30);
    await prisma.$executeRaw`UPDATE "SchoolSettings" SET "udiseCode" = ${code} WHERE "id" = 'singleton'`;
  }
  res.json({ ...row, udiseCode: await readUdise() });
});
