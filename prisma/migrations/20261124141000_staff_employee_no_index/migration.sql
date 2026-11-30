-- The partial unique index from the previous migration cannot be described in schema.prisma, so later "migrate dev"
-- runs would try to remove it. Duplicates are prevented by the server, which numbers staff under a lock.
DROP INDEX IF EXISTS "Staff_employeeNo_key";
