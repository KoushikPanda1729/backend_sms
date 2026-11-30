-- IFSC code of the bank branch an account is held at (empty for cash / UPI accounts).
ALTER TABLE "Account" ADD COLUMN "ifsc" TEXT NOT NULL DEFAULT '';
