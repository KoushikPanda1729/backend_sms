# Multi-tenant notes

One Postgres database. `public` holds the registry (School, UserDirectory, Session, SuperAdmin, UserTotp, AuditLog);
each school has its own schema `school_<code>` with all app tables. The current school is `skm` (`school_skm`).

## Everyday commands
- Run: `npm run dev` (creates the registry tables and the first platform admin from `.env` on start).
- After adding a Prisma migration: `npx tsx scripts/tenancy/migrate-all.ts` (applies it to every school). Back up first.
- All checks: `scripts/check-all.sh` (type checks + `scripts/checks/tenancy.check.ts` + `security.check.ts`).
- Platform admin API: `POST /super/login`, then `/super/schools` (create, list, PATCH name/status/modules, reset-admin,
  device-key, impersonate, DELETE with `{confirm: "<code>"}`), `/super/migrate-all`, `/super/audit`.

## .env
`SUPER_ADMIN_USERNAME`, `SUPER_ADMIN_PASSWORD` (12+ chars, letters and digits; used only when no platform admin exists yet),
`CORS_ORIGINS` (web app addresses; required in production), `JWT_SECRET` (32+ random chars in production),
`TRUST_PROXY` (behind a proxy), `DEFAULT_REGISTER_SCHOOL` (opt-in: lets the current mobile app register without a school code),
`DEFAULT_DEVICE_SCHOOL` (school for the old `DEVICE_KEY` machine key; default `skm`), `LEGACY_FILES_TENANT` (school whose files keep the old unprefixed layout; default `skm`).

## Rollback (to one database, one school)
1. Stop the backend.
2. `npx tsx scripts/tenancy/move-to-tenant.ts --rollback skm` moves every table and enum back into `public`.
   (Or restore `data/pre-tenancy-backup-*.sql`.)
3. The old code only works with the tables in `public` and `DATABASE_URL=...?schema=public`.
Data written after the move (audit rows, role switches) lives in `school_skm."AuditLog"` / `"RolePermission"` and comes along.

## Known limits
- Rate limits and the auth cache are in memory: per server process. Behind several instances, move them to a shared store.
- The mobile app must send `x-client: mobile` and use `/auth/refresh` (15-minute access token); it is not changed yet.
- A user row removed by cascade (e.g. deleting a staff member) does not remove its username from `UserDirectory`.
