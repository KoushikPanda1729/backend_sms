// Makes sure Class XI and Class XII each have the four streams as sections: Science, Arts, Commerce, Others.
// Only adds what is missing; never touches existing sections or students. Re-runnable.
//   npx tsx scripts/seed-streams.ts
// NOTE: .env points at the LIVE database, so this adds rows there (4 small rows at most per class). Take a backup first if you like.
import "dotenv/config";
import { prisma } from "../src/lib/prisma";

const STREAMS = ["Science", "Arts", "Commerce", "Others"];
async function main() {
  for (const cls of await prisma.class.findMany({ where: { name: { in: ["Class XI", "Class XII"] } }, include: { sections: true } })) {
    for (const name of STREAMS) {
      if (cls.sections.some((s) => s.name.toLowerCase() === name.toLowerCase())) { console.log(`${cls.name}: ${name} already there`); continue; }
      await prisma.section.create({ data: { classId: cls.id, name } });
      console.log(`${cls.name}: added ${name}`);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
