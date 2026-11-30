-- Bill-level discount + per-student standing discount (additive; existing rows unaffected).
ALTER TABLE "FeeRecord" ADD COLUMN "discountType" TEXT,
ADD COLUMN "discountValue" INTEGER,
ADD COLUMN "discountReason" TEXT,
ADD COLUMN "discountBy" TEXT;

ALTER TABLE "Student" ADD COLUMN "standingDiscountPercent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "standingDiscountReason" TEXT;
