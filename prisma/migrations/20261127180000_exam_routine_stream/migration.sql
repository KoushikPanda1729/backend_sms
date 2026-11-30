-- Class XI / XII: an exam paper can be for one stream (Science, Arts) or common to the whole class ('', every existing paper).
ALTER TABLE "ExamTimetableRow" ADD COLUMN "stream" TEXT NOT NULL DEFAULT '';
