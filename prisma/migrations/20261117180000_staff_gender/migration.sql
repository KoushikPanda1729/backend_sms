-- Staff gender (the Gender enum already exists). Nullable, so existing staff are untouched.
ALTER TABLE "Staff" ADD COLUMN "gender" "Gender";
