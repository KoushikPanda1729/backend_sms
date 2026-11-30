// Fills father's name, blood group, religion and caste for existing students from the old system's export (data/Student List.txt),
// matched on the admission number. It only fills EMPTY fields, never overwrites what is already there.
//   npx tsx scripts/seed-student-details.ts            (dry run: shows what would change, writes nothing)
//   npx tsx scripts/seed-student-details.ts --apply    (writes)
import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/lib/prisma";

const FILE = path.join(__dirname, "..", "..", "data", "Student List.txt");
const APPLY = process.argv.includes("--apply");

// The export is several JSON documents joined into one text file (one per page).
function readStudents(): any[] {
  const txt = readFileSync(FILE, "utf8");
  const out: any[] = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < txt.length; i++) {
    const c = txt[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") { if (depth++ === 0) start = i; }
    else if (c === "}") { if (--depth === 0) out.push(...(JSON.parse(txt.slice(start, i + 1)).student ?? [])); }
  }
  return out;
}

const BLOOD = new Set(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
const RELIGION: Record<string, string> = { ISLAM: "Muslim", MUSLIM: "Muslim", HINDUISM: "Hindu", HINDU: "Hindu", CHRISTIANITY: "Christian", CHRISTIAN: "Christian", SIKHISM: "Sikh", SIKH: "Sikh", BUDDHISM: "Buddhist", BUDDHIST: "Buddhist", JAINISM: "Jain", JAIN: "Jain" };
const title = (v: string) => v.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\b(Sc|St|Obc)\b/g, (m) => m.toUpperCase());
const clean = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

async function main() {
  const rows = readStudents();
  const byNo = new Map<string, any>();
  for (const r of rows) { const d = r.studentID; if (d && typeof d === "object" && r.systemID) byNo.set(String(r.systemID).trim(), d); }
  const db = await prisma.student.findMany({ select: { id: true, admissionNo: true, name: true, fatherName: true, bloodGroup: true, religion: true, caste: true } });

  const stats = { inFile: byNo.size, inDb: db.length, matched: 0, notInFile: [] as string[], blood: 0, father: 0, religion: 0, caste: 0, skipped: [] as string[] };
  const updates: { id: string; data: Record<string, string> }[] = [];
  for (const s of db) {
    const d = byNo.get(s.admissionNo);
    if (!d) { stats.notInFile.push(`${s.admissionNo} ${s.name}`); continue; }
    stats.matched++;
    const data: Record<string, string> = {};
    const bg = clean(d.bloodGroup).toUpperCase();
    if (bg) { if (BLOOD.has(bg)) { if (!s.bloodGroup) { data.bloodGroup = bg; stats.blood++; } } else stats.skipped.push(`${s.admissionNo}: blood group "${d.bloodGroup}"`); }
    const father = clean(d.fatherName);
    if (father && !s.fatherName) { data.fatherName = father; stats.father++; }
    const rel = clean(d.religion).toUpperCase();
    if (rel && !s.religion) { if (RELIGION[rel]) { data.religion = RELIGION[rel]; stats.religion++; } else { data.religion = title(rel); stats.religion++; } }
    const caste = clean(d.caste);
    if (caste && !s.caste) {
      if (/^indian$/i.test(caste)) stats.skipped.push(`${s.admissionNo}: caste "${caste}" (that is a nationality, not a caste)`);
      else { data.caste = title(caste); stats.caste++; }
    }
    if (Object.keys(data).length) updates.push({ id: s.id, data });
  }

  console.log(`File: ${stats.inFile} students with details. Database: ${stats.inDb} students. Matched on admission number: ${stats.matched}.`);
  console.log(`Would fill: blood group ${stats.blood}, father's name ${stats.father}, religion ${stats.religion}, caste ${stats.caste}  (${updates.length} students change)`);
  console.log(`Students in the database but not in the file (${stats.notInFile.length}): ${stats.notInFile.slice(0, 5).join("; ")}${stats.notInFile.length > 5 ? " …" : ""}`);
  console.log(`Skipped values (${stats.skipped.length}): ${stats.skipped.slice(0, 8).join("; ")}`);
  const sample = updates.slice(0, 3).map((u) => JSON.stringify(u.data));
  console.log("Sample:", sample.join(" | "));

  if (!APPLY) { console.log("\nDry run only. Nothing was written. Run again with --apply to write."); return; }
  let done = 0;
  for (let i = 0; i < updates.length; i += 20) {
    await prisma.$transaction(updates.slice(i, i + 20).map((u) => prisma.student.update({ where: { id: u.id }, data: u.data })));
    done += Math.min(20, updates.length - i);
  }
  console.log(`\nWritten: ${done} students updated.`);
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
