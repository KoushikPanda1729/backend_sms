-- Print Setting page removed; its options were never read by any printout.
ALTER TABLE "SchoolSettings" DROP COLUMN "letterhead",
DROP COLUMN "watermark",
DROP COLUMN "signature",
DROP COLUMN "footerNote",
DROP COLUMN "paperSize";
