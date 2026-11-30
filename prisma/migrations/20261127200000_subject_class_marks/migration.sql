-- Each class can have its own full / pass marks for a subject. NULL = use the subject's own (every existing link).
ALTER TABLE "SubjectClass" ADD COLUMN "fullMarks" INTEGER;
ALTER TABLE "SubjectClass" ADD COLUMN "passMarks" INTEGER;
