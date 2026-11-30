-- AlterTable: two optional columns, empty for existing students.
ALTER TABLE "Student" ADD COLUMN "penNo" TEXT,
ADD COLUMN "udiseNo" TEXT;
