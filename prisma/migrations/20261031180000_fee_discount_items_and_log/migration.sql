-- Per-fee-head discount + permanent discount history (additive; existing rows unaffected).
ALTER TABLE "FeeRecordItem" ADD COLUMN "discountType" TEXT,
ADD COLUMN "discountValue" INTEGER;

CREATE TABLE "FeeDiscountLog" (
    "id" TEXT NOT NULL,
    "feeRecordId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "studentName" TEXT NOT NULL,
    "admissionNo" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "grossAmount" INTEGER NOT NULL,
    "discountAmount" INTEGER NOT NULL,
    "netAmount" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "by" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeeDiscountLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FeeDiscountLog_at_idx" ON "FeeDiscountLog"("at");
CREATE INDEX "FeeDiscountLog_studentId_idx" ON "FeeDiscountLog"("studentId");
