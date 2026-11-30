ALTER TABLE "Staff" ADD COLUMN "photoKey" TEXT,
  ADD COLUMN "monthlySalary" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "joinedOn" DATE;

CREATE TABLE "SalaryPayment" (
  "id" TEXT NOT NULL,
  "staffId" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "amount" INTEGER NOT NULL,
  "paidOn" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "mode" TEXT NOT NULL DEFAULT 'Cash',
  "note" TEXT,
  CONSTRAINT "SalaryPayment_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "SalaryPayment" ADD CONSTRAINT "SalaryPayment_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;
