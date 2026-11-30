-- Which sidebar sections a login may open. Empty = every page (full admin access), so existing logins are unchanged.
ALTER TABLE "User" ADD COLUMN "pageAccess" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
