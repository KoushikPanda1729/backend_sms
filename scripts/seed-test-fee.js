// One-off: creates one test student with a ₹4,000 due fee record, so you can test
// collecting it in installments (e.g. ₹1000, then ₹400, then ₹500) from Student's Fees.
// Run from backend/:  node scripts/seed-test-fee.js
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

async function main() {
  const section = await prisma.section.findFirst({ include: { class: true } });
  if (!section) throw new Error("No class/section exists yet — create one first.");

  const student = await prisma.student.create({
    data: {
      name: "Test Student",
      admissionNo: `TEST${Date.now()}`,
      classId: section.classId,
      sectionId: section.id,
      gender: "MALE",
      dob: new Date("2015-01-01"),
      guardianName: "Test Guardian",
      guardianPhone: "9876543210",
    },
  });

  const fee = await prisma.feeRecord.create({
    data: {
      studentId: student.id,
      dueDate: new Date(),
      items: { create: [{ label: "Test Fee", amount: 4000 }] },
    },
  });

  console.log(`Created: ${student.name} (${student.admissionNo}) in ${section.class.name} - ${section.name}`);
  console.log(`Fee record ${fee.id} — due ₹4000. Open Student's Fees and search "Test Student" to collect payments against it.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
