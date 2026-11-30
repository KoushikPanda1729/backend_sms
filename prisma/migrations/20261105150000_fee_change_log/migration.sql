-- CreateTable
CREATE TABLE "FeeChangeLog" (
    "id" TEXT NOT NULL,
    "feeRecordId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "studentName" TEXT NOT NULL,
    "admissionNo" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "by" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeeChangeLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FeeChangeLog_feeRecordId_idx" ON "FeeChangeLog"("feeRecordId");

-- CreateIndex
CREATE INDEX "FeeChangeLog_at_idx" ON "FeeChangeLog"("at");
