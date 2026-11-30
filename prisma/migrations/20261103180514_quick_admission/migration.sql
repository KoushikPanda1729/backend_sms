-- AlterTable: gender and guardian name become fillable later (quick admission leaves them blank)
ALTER TABLE "Student" ALTER COLUMN "gender" DROP NOT NULL;
ALTER TABLE "Student" ALTER COLUMN "guardianName" SET DEFAULT '';
