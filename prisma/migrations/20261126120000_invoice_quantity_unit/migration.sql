-- Billing: how much of the item was bought, and in what unit (g, kg, ml, l, pcs, … or any unit typed by hand).
ALTER TABLE "Invoice" ADD COLUMN "quantity" DOUBLE PRECISION;
ALTER TABLE "Invoice" ADD COLUMN "unit" TEXT NOT NULL DEFAULT '';
