-- The school's U-DISE code, shown in Account Setting after the registration number.
ALTER TABLE "SchoolSettings" ADD COLUMN "udiseCode" TEXT NOT NULL DEFAULT '';
