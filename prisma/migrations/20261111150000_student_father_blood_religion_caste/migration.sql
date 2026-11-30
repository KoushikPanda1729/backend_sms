-- AlterTable: four optional columns, all empty for existing students.
ALTER TABLE "Student" ADD COLUMN "fatherName" TEXT,
ADD COLUMN "bloodGroup" TEXT,
ADD COLUMN "religion" TEXT,
ADD COLUMN "caste" TEXT;
