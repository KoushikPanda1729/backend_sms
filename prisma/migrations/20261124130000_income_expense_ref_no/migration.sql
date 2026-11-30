-- Receipt / voucher / bill number on Income & Expenses entries (optional, empty when not given).
ALTER TABLE "IncomeExpenseEntry" ADD COLUMN "refNo" TEXT NOT NULL DEFAULT '';
