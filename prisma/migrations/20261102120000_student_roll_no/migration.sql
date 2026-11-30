-- AlterTable
ALTER TABLE "Student" ADD COLUMN "rollNo" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "Student_classId_sectionId_rollNo_key" ON "Student"("classId", "sectionId", "rollNo");
