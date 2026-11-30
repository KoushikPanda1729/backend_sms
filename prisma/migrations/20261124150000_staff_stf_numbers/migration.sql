-- Teachers keep "EMP/<YY>/<00000>"; non-teaching staff get their own series "STF/<YY>/<00000>". Everyone is renumbered
-- here so each series starts at 00001, in the order people were added, by the year they were added.
UPDATE "Staff" s
SET "employeeNo" = (CASE WHEN n."isTeaching" THEN 'EMP/' ELSE 'STF/' END) || to_char(n."createdAt", 'YY') || '/' || lpad(n.seq::text, 5, '0')
FROM (
  SELECT "id", "isTeaching", "createdAt",
         row_number() OVER (PARTITION BY "isTeaching", to_char("createdAt", 'YY') ORDER BY "createdAt", "id") AS seq
  FROM "Staff"
) n
WHERE s."id" = n."id";
