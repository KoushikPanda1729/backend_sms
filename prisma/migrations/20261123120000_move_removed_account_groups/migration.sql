-- Only "Bank Accounts" remains as an account group; move accounts filed under the removed groups into it.
UPDATE "Account" SET "group" = 'Bank Accounts'
WHERE "group" IN ('Cash-in-Hand', 'Cash-in-Account', 'Fee Income', 'Vendor Payables', 'Salary & Wages');
