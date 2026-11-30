-- Class XI / XII: each stream (Science, Arts, Commerce, Others) can have its own timetable.
-- '' = common to the whole section (every existing timetable keeps this, so nothing changes for it).
ALTER TABLE "TimetableSlot" ADD COLUMN "stream" TEXT NOT NULL DEFAULT '';

DROP INDEX "TimetableSlot_classId_sectionId_dayOfWeek_periodId_key";
CREATE UNIQUE INDEX "TimetableSlot_classId_sectionId_stream_dayOfWeek_periodId_key" ON "TimetableSlot"("classId", "sectionId", "stream", "dayOfWeek", "periodId");
