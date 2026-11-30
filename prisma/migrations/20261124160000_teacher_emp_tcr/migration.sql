-- Teacher IDs become "EMP/TCR/<YY>/<00000>" (were "EMP/<YY>/<00000>"); the number part stays the same.
UPDATE "Staff" SET "employeeNo" = 'EMP/TCR/' || substring("employeeNo" from 5)
WHERE "isTeaching" AND "employeeNo" ~ '^EMP/[0-9]{2}/[0-9]+$';
