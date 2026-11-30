// Class XI / XII: the stream (Science, Arts, Commerce, Others) used to be stored as a section name. It is now its own field
// (Student.stream) and the section is A / B like any other class. This script, for those two classes:
//   1. sets student.stream from the old section name and moves the student into Section A of the same class,
//   2. removes the stream-named sections once nothing uses them (no students, homework or timetable).
// Roll numbers are untouched (they are already unique across each class). Re-runnable. Needs the Student.stream column
// (npx prisma migrate deploy).
//   npx tsx scripts/move-streams-to-field.ts            dry run: shows what would change
//   npx tsx scripts/move-streams-to-field.ts --apply    writes
import "dotenv/config";
import { prisma } from "../src/lib/prisma";

const STREAMS = ["Science", "Arts", "Commerce", "Others"];
const APPLY = process.argv.includes("--apply");

async function main() {
  const classes = await prisma.class.findMany({ where: { name: { in: ["Class XI", "Class XII"] } }, include: { sections: true } });
  for (const cls of classes) {
    const secA = cls.sections.find((s) => s.name === "A");
    if (!secA) { console.log(`${cls.name}: no Section A, skipped`); continue; }
    const streamSections = cls.sections.filter((s) => STREAMS.includes(s.name));
    for (const sec of streamSections) {
      const students = await prisma.student.findMany({ where: { sectionId: sec.id }, select: { id: true } });
      console.log(`${cls.name}: ${students.length} student(s) in "${sec.name}" -> stream ${sec.name}, Section A`);
      if (APPLY && students.length) {
        for (let i = 0; i < students.length; i += 20) {
          await prisma.$transaction(students.slice(i, i + 20).map((s) => prisma.student.update({ where: { id: s.id }, data: { stream: sec.name, sectionId: secA.id } })));
        }
      }
    }
    for (const sec of streamSections) {
      const [st, hw, tt] = await Promise.all([
        prisma.student.count({ where: { sectionId: sec.id } }),
        prisma.homework.count({ where: { sectionId: sec.id } }),
        prisma.timetableSlot.count({ where: { sectionId: sec.id } }),
      ]);
      const inUse = APPLY ? st + hw + tt > 0 : hw + tt > 0; // in a dry run the students are still there but would move
      if (inUse) { console.log(`${cls.name}: keeping "${sec.name}" (used by ${st} students, ${hw} homework, ${tt} timetable slots)`); continue; }
      console.log(`${cls.name}: ${APPLY ? "removing" : "would remove"} empty section "${sec.name}"`);
      if (APPLY) await prisma.section.delete({ where: { id: sec.id } });
    }
  }
  if (!APPLY) console.log("\nDry run only. Nothing was written. Run again with --apply to write.");
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
