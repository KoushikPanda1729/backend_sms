CREATE TABLE "SalaryLine" (
  "id" TEXT NOT NULL,
  "staffId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "amount" INTEGER NOT NULL,
  "month" TEXT,
  CONSTRAINT "SalaryLine_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "SalaryLine" ADD CONSTRAINT "SalaryLine_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;
