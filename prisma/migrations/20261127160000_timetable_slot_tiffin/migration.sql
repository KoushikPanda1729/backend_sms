-- A single period on a single day can be the tiffin break (no subject or teacher).
ALTER TABLE "TimetableSlot" ADD COLUMN "isTiffin" BOOLEAN NOT NULL DEFAULT false;
