-- How a paper is taken (Written, Oral, Practical), printed in the admit card's TYPE column. Every existing paper stays 'Written'.
ALTER TABLE "ExamTimetableRow" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'Written';
