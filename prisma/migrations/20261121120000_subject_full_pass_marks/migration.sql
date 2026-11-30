-- Per-subject full and pass marks. Every existing subject starts at 100 and 33, so nothing changes until they are edited.
ALTER TABLE "Subject" ADD COLUMN "fullMarks" INTEGER NOT NULL DEFAULT 100;
ALTER TABLE "Subject" ADD COLUMN "passMarks" INTEGER NOT NULL DEFAULT 33;
