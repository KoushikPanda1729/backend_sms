import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

const CLASS_NAMES = [
  "Class - Pre Nursery", "Class - Lower Nursery", "Class - Upper Nursery",
  "Class I", "Class II", "Class III", "Class IV", "Class V", "Class VI",
  "Class VII", "Class VIII", "Class IX", "Class X", "Class XI", "Class XII",
];

async function main() {
  console.log("Seeding classes + sections...");
  const classes = await Promise.all(
    CLASS_NAMES.map((name, i) => prisma.class.upsert({ where: { name }, update: {}, create: { name, order: i + 1 } })),
  );
  const sectionsByClass = new Map<string, { A: string; B: string }>();
  for (const c of classes) {
    const a = await prisma.section.upsert({ where: { classId_name: { classId: c.id, name: "A" } }, update: {}, create: { classId: c.id, name: "A" } });
    const b = await prisma.section.upsert({ where: { classId_name: { classId: c.id, name: "B" } }, update: {}, create: { classId: c.id, name: "B" } });
    sectionsByClass.set(c.name, { A: a.id, B: b.id });
  }
  const classV = classes.find((c) => c.name === "Class V")!;
  const sectionVA = sectionsByClass.get("Class V")!.A;

  console.log("Seeding subjects...");
  const subjectDefs = [
    { name: "Mathematics", code: "MATH" },
    { name: "Science", code: "SCI" },
    { name: "English", code: "ENG" },
    { name: "Bengali", code: "BEN" },
  ];
  const subjects = await Promise.all(
    subjectDefs.map((s) => prisma.subject.upsert({ where: { code: s.code }, update: {}, create: s })),
  );
  await prisma.$transaction(
    subjects.flatMap((s) => classes.map((c) => prisma.subjectClass.upsert({ where: { subjectId_classId: { subjectId: s.id, classId: c.id } }, update: {}, create: { subjectId: s.id, classId: c.id } }))),
  );

  console.log("Seeding staff...");
  const kallol = await prisma.staff.upsert({
    where: { id: "staff-kallol" },
    update: {},
    create: { id: "staff-kallol", name: "Kallol Mukherjee", role: "Senior Teacher", department: "Mathematics", phone: "+91 98300 11111", email: "kallol@skm.edu", isTeaching: true },
  });
  const moushumi = await prisma.staff.upsert({
    where: { id: "staff-moushumi" },
    update: {},
    create: { id: "staff-moushumi", name: "Moushumi Dutta", role: "Teacher", department: "Science", phone: "+91 98300 22222", email: "moushumi@skm.edu", isTeaching: true },
  });
  const priya = await prisma.staff.upsert({
    where: { id: "staff-priya" },
    update: {},
    create: { id: "staff-priya", name: "Priya Bose", role: "Teacher", department: "English", phone: "+91 98300 33333", email: "priya@skm.edu", isTeaching: true },
  });
  const debjani = await prisma.staff.upsert({
    where: { id: "staff-debjani" },
    update: {},
    create: { id: "staff-debjani", name: "Debjani Roy", role: "Teacher", department: "Bengali", phone: "+91 98300 44444", email: "debjani@skm.edu", isTeaching: true },
  });
  const admin = await prisma.staff.upsert({
    where: { id: "staff-admin" },
    update: {},
    create: { id: "staff-admin", name: "School Admin", role: "Principal", department: "Administration", phone: "+91 98300 00000", email: "admin@skm.edu", isTeaching: false },
  });

  await prisma.section.update({ where: { id: sectionVA }, data: { classTeacherId: kallol.id, capacity: 40 } });

  console.log("Seeding students...");
  const studentDefs = [
    { name: "Aarav Sharma", admissionNo: "ADM2021045", rollLabel: "1", dob: "2016-03-12", bloodGroup: "B+", guardianName: "Rakesh Sharma", guardianPhone: "+91 98765 43210" },
    { name: "Diya Patel", admissionNo: "ADM2021046", rollLabel: "2", dob: "2016-07-03", bloodGroup: "A+", guardianName: "Nilesh Patel", guardianPhone: "+91 98765 11223" },
    { name: "Kabir Singh", admissionNo: "ADM2021047", rollLabel: "3", dob: "2015-11-21", bloodGroup: "O+", guardianName: "Harpreet Singh", guardianPhone: "+91 98765 22334" },
    { name: "Myra Roy", admissionNo: "ADM2021048", rollLabel: "4", dob: "2016-02-05", bloodGroup: "AB+", guardianName: "Subrata Roy", guardianPhone: "+91 98765 33445" },
    { name: "Vivaan Ghosh", admissionNo: "ADM2021049", rollLabel: "5", dob: "2016-09-18", bloodGroup: "B-", guardianName: "Amit Ghosh", guardianPhone: "+91 98765 44556" },
  ];
  const students = [];
  for (const s of studentDefs) {
    const student = await prisma.student.upsert({
      where: { admissionNo: s.admissionNo },
      update: {},
      create: {
        name: s.name,
        admissionNo: s.admissionNo,
        classId: classV.id,
        sectionId: sectionVA,
        gender: "MALE",
        dob: new Date(s.dob),
        guardianName: s.guardianName,
        guardianPhone: s.guardianPhone,
      },
    });
    students.push(student);
  }
  const aarav = students[0];

  console.log("Seeding exam grades, exam + marks + results...");
  const gradeDefs = [
    { grade: "A+", minPercent: 90, maxPercent: 100, gradePoint: 10, remark: "Outstanding" },
    { grade: "A", minPercent: 75, maxPercent: 89, gradePoint: 9, remark: "Excellent" },
    { grade: "B", minPercent: 60, maxPercent: 74, gradePoint: 8, remark: "Good" },
    { grade: "C", minPercent: 33, maxPercent: 59, gradePoint: 6, remark: "Average" },
    { grade: "F", minPercent: 0, maxPercent: 32, gradePoint: 0, remark: "Needs improvement" },
  ];
  for (const g of gradeDefs) {
    const existing = await prisma.examGrade.findFirst({ where: { grade: g.grade } });
    if (!existing) await prisma.examGrade.create({ data: g });
  }

  const firstUnitTest = await prisma.examSetup.upsert({
    where: { id: "exam-first-unit-test" },
    update: {},
    create: { id: "exam-first-unit-test", examName: "First Unit Test", classRangeLabel: "Class V - X", startDate: new Date("2026-08-10"), endDate: new Date("2026-08-17"), status: "COMPLETED" },
  });
  const halfYearly = await prisma.examSetup.upsert({
    where: { id: "exam-half-yearly" },
    update: {},
    create: { id: "exam-half-yearly", examName: "Half Yearly", classRangeLabel: "Class V - X", startDate: new Date("2026-10-03"), endDate: new Date("2026-10-09"), status: "UPCOMING" },
  });

  const subjectByCode = Object.fromEntries(subjects.map((s) => [s.code, s]));
  const routineDefs = [
    { subject: "MATH", date: "2026-08-10", teacher: moushumi.id },
    { subject: "SCI", date: "2026-08-12", teacher: priya.id },
    { subject: "ENG", date: "2026-08-14", teacher: debjani.id },
    { subject: "BEN", date: "2026-08-17", teacher: kallol.id },
  ];
  for (const r of routineDefs) {
    const exists = await prisma.examTimetableRow.findFirst({ where: { examId: firstUnitTest.id, classId: classV.id, subjectId: subjectByCode[r.subject].id } });
    if (!exists) {
      await prisma.examTimetableRow.create({ data: { examId: firstUnitTest.id, classId: classV.id, subjectId: subjectByCode[r.subject].id, date: new Date(r.date), time: "10:00 AM - 11:30 AM", published: true } });
    }
    const allocExists = await prisma.teacherAllocation.findFirst({ where: { examId: firstUnitTest.id, subjectId: subjectByCode[r.subject].id, classId: classV.id } });
    if (!allocExists) {
      await prisma.teacherAllocation.create({ data: { examId: firstUnitTest.id, subjectId: subjectByCode[r.subject].id, classId: classV.id, teacherId: r.teacher } });
    }
  }

  const marksByStudent: Record<string, Record<string, number>> = {
    [students[0].id]: { MATH: 88, SCI: 79, ENG: 85, BEN: 90 },
    [students[1].id]: { MATH: 95, SCI: 91, ENG: 89, BEN: 93 },
    [students[2].id]: { MATH: 72, SCI: 68, ENG: 75, BEN: 70 },
    [students[3].id]: { MATH: 80, SCI: 85, ENG: 78, BEN: 82 },
    [students[4].id]: { MATH: 65, SCI: 60, ENG: 70, BEN: 68 },
  };
  for (const [studentId, marks] of Object.entries(marksByStudent)) {
    for (const [code, obtained] of Object.entries(marks)) {
      await prisma.mark.upsert({
        where: { studentId_examId_subjectId: { studentId, examId: firstUnitTest.id, subjectId: subjectByCode[code].id } },
        update: { obtained },
        create: { studentId, examId: firstUnitTest.id, subjectId: subjectByCode[code].id, obtained, fullMarks: 100 },
      });
    }
  }

  console.log("Seeding attendance (Apr-Sep 2026 weekdays)...");
  const start = new Date("2026-04-01");
  const end = new Date("2026-09-27");
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const day = d.getDay();
    if (day === 0 || day === 6) continue;
    const date = new Date(d);
    const ops = students.map((s) => {
      const onLeave = s.id === aarav.id && date.getDate() % 13 === 0;
      const isAbsent = !onLeave && (date.getDate() + Number(studentDefs.find((sd) => sd.admissionNo === s.admissionNo)!.rollLabel)) % 11 === 0;
      const status = onLeave ? "LEAVE" : isAbsent ? "ABSENT" : "PRESENT";
      return prisma.attendanceRecord.upsert({
        where: { studentId_date: { studentId: s.id, date } },
        update: {},
        create: { studentId: s.id, date, status: status as any },
      });
    });
    await prisma.$transaction(ops);
  }

  console.log("Seeding fee heads + records...");
  const tuition = await prisma.feeHead.upsert({ where: { id: "fee-tuition" }, update: {}, create: { id: "fee-tuition", name: "Tuition Fee", frequency: "QUARTERLY", amount: 4500 } });
  const library = await prisma.feeHead.upsert({ where: { id: "fee-library" }, update: {}, create: { id: "fee-library", name: "Library Fee", frequency: "ANNUALLY", amount: 300 } });
  const transport = await prisma.feeHead.upsert({ where: { id: "fee-transport" }, update: {}, create: { id: "fee-transport", name: "Bus Transport", frequency: "QUARTERLY", amount: 1800 } });
  for (const head of [tuition, library, transport]) {
    await prisma.feeHeadClass.upsert({ where: { feeHeadId_classId: { feeHeadId: head.id, classId: classV.id } }, update: {}, create: { feeHeadId: head.id, classId: classV.id } });
  }
  const existingBill = await prisma.feeRecord.findFirst({ where: { studentId: aarav.id } });
  if (!existingBill) {
    await prisma.feeRecord.create({
      data: {
        studentId: aarav.id,
        dueDate: new Date("2026-09-30"),
        paid: 4800,
        status: "PAID",
        items: { create: [{ feeHeadId: tuition.id, label: "Tuition Fee", amount: 4500 }, { feeHeadId: library.id, label: "Library Fee", amount: 300 }] },
      },
    });
    await prisma.feeRecord.create({
      data: { studentId: aarav.id, dueDate: new Date("2026-10-05"), paid: 0, status: "DUE", items: { create: [{ feeHeadId: transport.id, label: "Bus Transport", amount: 1800 }] } },
    });
  }

  console.log("Seeding notices + homework...");
  const noticeExists = await prisma.notice.findFirst({ where: { title: "Durga Puja Vacation" } });
  if (!noticeExists) {
    await prisma.notice.create({ data: { title: "Durga Puja Vacation", message: "School will remain closed from 12 Oct to 22 Oct for Durga Puja.", audienceLabel: "All Classes", date: new Date("2026-09-25"), priority: "HIGH" } });
    await prisma.notice.create({ data: { title: "Parent-Teacher Meeting", message: "PTM for Class V will be held on 4 Oct 2026, 10 AM onwards.", audienceLabel: "Class V", date: new Date("2026-09-22"), priority: "NORMAL" } });
  }
  const hwExists = await prisma.homework.findFirst({ where: { title: "Fractions worksheet 3" } });
  if (!hwExists) {
    await prisma.homework.create({
      data: {
        classId: classV.id, sectionId: sectionVA, subjectId: subjectByCode.MATH.id, title: "Fractions worksheet 3",
        assignedOn: new Date("2026-09-20"), dueOn: new Date("2026-09-24"), teacherId: kallol.id, status: "PUBLISHED",
        questions: { create: [{ order: 0, text: "Complete Q1-Q15 from Chapter 6 (Fractions) in the workbook." }, { order: 1, text: "Show full working for each step, not just the final answer." }] },
      },
    });
  }

  console.log("Seeding login users (admin / teacher / parent)...");
  const pw = await bcrypt.hash("password123", 10);
  await prisma.user.upsert({ where: { username: "admin" }, update: {}, create: { username: "admin", passwordHash: pw, role: "ADMIN", staffId: admin.id } });
  await prisma.user.upsert({ where: { username: "kallol.teacher" }, update: {}, create: { username: "kallol.teacher", passwordHash: pw, role: "TEACHER", staffId: kallol.id } });
  await prisma.user.upsert({ where: { username: "aarav.parent" }, update: {}, create: { username: "aarav.parent", passwordHash: pw, role: "PARENT", studentId: aarav.id } });

  console.log("Done. Login with username/password123 for: admin, kallol.teacher, aarav.parent");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
