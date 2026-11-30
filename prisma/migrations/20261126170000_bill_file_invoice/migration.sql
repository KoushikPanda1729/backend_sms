-- Billing: an uploaded bill file can belong to one invoice (attached in the New / Edit Invoice popup).
ALTER TABLE "VendorBillFile" ADD COLUMN "invoiceId" TEXT;
CREATE INDEX "VendorBillFile_invoiceId_idx" ON "VendorBillFile"("invoiceId");
ALTER TABLE "VendorBillFile" ADD CONSTRAINT "VendorBillFile_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;
