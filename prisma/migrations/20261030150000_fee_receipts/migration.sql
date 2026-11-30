-- AlterTable
ALTER TABLE "FeeRecord" ADD COLUMN "paidOn" TIMESTAMP(3),
ADD COLUMN "paymentMode" TEXT,
ADD COLUMN "receiptNo" TEXT;

-- CreateTable
CREATE TABLE "ReceiptCounter" (
    "year" INTEGER NOT NULL,
    "last" INTEGER NOT NULL,

    CONSTRAINT "ReceiptCounter_pkey" PRIMARY KEY ("year")
);

-- CreateIndex
CREATE UNIQUE INDEX "FeeRecord_receiptNo_key" ON "FeeRecord"("receiptNo");
