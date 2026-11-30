-- CreateTable
CREATE TABLE "FeePayment" (
    "id" TEXT NOT NULL,
    "feeRecordId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "paidOn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paymentMode" TEXT NOT NULL,
    "receiptNo" TEXT NOT NULL,

    CONSTRAINT "FeePayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FeePayment_receiptNo_key" ON "FeePayment"("receiptNo");

-- AddForeignKey
ALTER TABLE "FeePayment" ADD CONSTRAINT "FeePayment_feeRecordId_fkey" FOREIGN KEY ("feeRecordId") REFERENCES "FeeRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: every bill already collected under the old single-shot system gets one payment row,
-- so its history and receipt aren't lost.
INSERT INTO "FeePayment" ("id", "feeRecordId", "amount", "paidOn", "paymentMode", "receiptNo")
SELECT 'feepay_' || "id", "id", "paid", COALESCE("paidOn", CURRENT_TIMESTAMP), COALESCE("paymentMode", 'Cash'), "receiptNo"
FROM "FeeRecord"
WHERE "receiptNo" IS NOT NULL;
