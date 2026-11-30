-- Counter was school-wide per year; now one sequence per (year, class).
DROP TABLE "AdmissionCounter";

CREATE TABLE "AdmissionCounter" (
    "year" INTEGER NOT NULL,
    "classId" TEXT NOT NULL,
    "last" INTEGER NOT NULL,

    CONSTRAINT "AdmissionCounter_pkey" PRIMARY KEY ("year","classId")
);
