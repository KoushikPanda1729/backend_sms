-- Link an additional charge to the bill it was put on (additive; existing rows unaffected).
ALTER TABLE "AdditionalFee" ADD COLUMN "feeRecordId" TEXT;

ALTER TABLE "AdditionalFee" ADD CONSTRAINT "AdditionalFee_feeRecordId_fkey" FOREIGN KEY ("feeRecordId") REFERENCES "FeeRecord"("id") ON DELETE SET NULL ON UPDATE CASCADE;
