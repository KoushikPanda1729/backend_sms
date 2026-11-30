-- Employee ID shown on Teacher / Staff lists: "EMP/<YY>/<00000>", numbered per year. New staff get the next number of
-- the present year from the server; existing staff are numbered here in the order they were added, by the year added.
ALTER TABLE "Staff" ADD COLUMN "employeeNo" TEXT NOT NULL DEFAULT '';

UPDATE "Staff" s
SET "employeeNo" = 'EMP/' || to_char(n."createdAt", 'YY') || '/' || lpad(n.seq::text, 5, '0')
FROM (
  SELECT "id", "createdAt",
         row_number() OVER (PARTITION BY to_char("createdAt", 'YY') ORDER BY "createdAt", "id") AS seq
  FROM "Staff"
) n
WHERE s."id" = n."id";

CREATE UNIQUE INDEX "Staff_employeeNo_key" ON "Staff" ("employeeNo") WHERE "employeeNo" <> '';
