-- AlterTable
ALTER TABLE "Student" ADD COLUMN "rfidNo" TEXT;

-- AlterTable
ALTER TABLE "SchoolSettings" ADD COLUMN "lateAfter" TEXT NOT NULL DEFAULT '09:00';

-- CreateIndex
CREATE UNIQUE INDEX "Student_rfidNo_key" ON "Student"("rfidNo");
