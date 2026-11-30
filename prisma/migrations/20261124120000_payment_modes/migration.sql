-- More payment modes for Income & Expenses entries (and manual ledger entries): UPI, card and cheque.
ALTER TYPE "LedgerMode" ADD VALUE IF NOT EXISTS 'UPI';
ALTER TYPE "LedgerMode" ADD VALUE IF NOT EXISTS 'CARD';
ALTER TYPE "LedgerMode" ADD VALUE IF NOT EXISTS 'CHEQUE';
