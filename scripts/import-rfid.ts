// Puts RFID card numbers on students. Usage:
//   npx tsx scripts/import-rfid.ts cards.json            (dry run: shows what would change, writes nothing)
//   npx tsx scripts/import-rfid.ts cards.json --apply    (writes it)
// cards.json = [{ "admissionNo": "AAAY26AA05", "card": "551243219" }, ...]
import "dotenv/config";
import fs from "fs";
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient();
  const apply = process.argv.includes("--apply");
  const rows: { admissionNo: string; card: string }[] = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const students = await p.student.findMany({ select: { id: true, admissionNo: true, rfidNo: true } });
  const byNo = new Map(students.map((s) => [s.admissionNo, s]));
  const taken = new Map(students.filter((s) => s.rfidNo).map((s) => [s.rfidNo!, s.admissionNo]));

  const todo: { id: string; card: string }[] = [];
  const skipped = { noStudent: 0, alreadyHasCard: 0, cardUsedByOther: 0, badNumber: 0 };
  for (const r of rows) {
    const s = byNo.get(r.admissionNo);
    if (!/^\d{6,20}$/.test(r.card)) skipped.badNumber++;
    else if (!s) skipped.noStudent++;
    else if (s.rfidNo) skipped.alreadyHasCard++;
    else if (taken.has(r.card)) skipped.cardUsedByOther++;
    else {
      todo.push({ id: s.id, card: r.card });
      taken.set(r.card, r.admissionNo);
    }
  }
  console.log(`cards in file: ${rows.length} | would set: ${todo.length} | skipped:`, JSON.stringify(skipped));
  if (apply) {
    await p.$transaction(todo.map((t) => p.student.update({ where: { id: t.id }, data: { rfidNo: t.card } })));
    console.log(`DONE: ${todo.length} students now have a card. Students with a card: ${await p.student.count({ where: { rfidNo: { not: null } } })}`);
  } else console.log("dry run only - nothing written. Add --apply to write.");
  await p.$disconnect();
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
