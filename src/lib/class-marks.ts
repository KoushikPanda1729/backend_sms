import { prisma } from "./prisma";

// A class's own full / pass marks for a subject (SubjectClass.fullMarks / passMarks), when set. Read and written with
// plain SQL so it works whether or not the Prisma client has been regenerated since the columns were added.

export type ClassMarks = { fullMarks: number | null; passMarks: number | null };
const key = (subjectId: string, classId: string) => `${subjectId}|${classId}`;

/** Every subject–class link that has its own full or pass marks, keyed "subjectId|classId". */
export async function classMarksMap(): Promise<Map<string, ClassMarks>> {
  const rows = await prisma.$queryRaw<{ subjectId: string; classId: string; fullMarks: number | null; passMarks: number | null }[]>`
    SELECT "subjectId", "classId", "fullMarks", "passMarks" FROM "SubjectClass"
    WHERE "fullMarks" IS NOT NULL OR "passMarks" IS NOT NULL`;
  return new Map(rows.map((r) => [key(r.subjectId, r.classId), { fullMarks: r.fullMarks, passMarks: r.passMarks }]));
}

/** The full / pass marks that apply to a subject in a class: the class's own if set, else the subject's. */
export function effectiveMarks(map: Map<string, ClassMarks>, subject: { id: string; fullMarks: number; passMarks: number }, classId: string | null | undefined) {
  const own = classId ? map.get(key(subject.id, classId)) : undefined;
  return { fullMarks: own?.fullMarks ?? subject.fullMarks, passMarks: own?.passMarks ?? subject.passMarks };
}

/** Sets (or with nulls, clears) a class's own full / pass marks for a subject. Returns false if the subject isn't in that class. */
export async function setClassMarks(subjectId: string, classId: string, fullMarks: number | null, passMarks: number | null) {
  const n = await prisma.$executeRaw`
    UPDATE "SubjectClass" SET "fullMarks" = ${fullMarks}, "passMarks" = ${passMarks}
    WHERE "subjectId" = ${subjectId} AND "classId" = ${classId}`;
  return n > 0;
}
