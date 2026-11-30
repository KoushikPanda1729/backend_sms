-- CreateEnum
CREATE TYPE "StudentType" AS ENUM ('HOSTELER', 'DAY_SCHOLAR', 'EXTERNAL');

-- AlterTable
ALTER TABLE "Student" ADD COLUMN "inCoaching" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "studentType" "StudentType" NOT NULL DEFAULT 'DAY_SCHOLAR';

-- System class for coaching-only students (skipped if it already exists)
INSERT INTO "Class" ("id", "name", "order") VALUES ('coaching-class', 'Coaching', 900) ON CONFLICT DO NOTHING;
INSERT INTO "Section" ("id", "classId", "name", "capacity")
SELECT 'coaching-section-a', "id", 'A', 0 FROM "Class" WHERE "name" = 'Coaching'
AND NOT EXISTS (SELECT 1 FROM "Section" WHERE "classId" = (SELECT "id" FROM "Class" WHERE "name" = 'Coaching'));
