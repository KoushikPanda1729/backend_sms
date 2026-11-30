-- Staff IDs become "EMP/STF/<YY>/<00000>" (were "STF/<YY>/<00000>"); the number part stays the same.
UPDATE "Staff" SET "employeeNo" = 'EMP/' || "employeeNo"
WHERE NOT "isTeaching" AND "employeeNo" ~ '^STF/[0-9]{2}/[0-9]+$';
