-- Billing: photos / PDFs of paper bills uploaded on a vendor's profile ("Uploaded Bills").
CREATE TABLE "VendorBillFile" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "contentType" TEXT NOT NULL DEFAULT '',
    "date" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VendorBillFile_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "VendorBillFile_vendorId_idx" ON "VendorBillFile"("vendorId");
ALTER TABLE "VendorBillFile" ADD CONSTRAINT "VendorBillFile_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
