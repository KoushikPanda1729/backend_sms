// Admission number: <school code><2-digit year><2-letter block><2-digit serial>, e.g. AAAY26AA05.
// One running count per year in admission order (AA01..AA99, AB01..AB99, ...), not tied to any class.
// Same style as the school's older system, so old and new students read the same.
export const ADMISSION_PREFIX = process.env.ADMISSION_PREFIX ?? "AAAY";
const PER_BLOCK = 99;

const letter = (i: number) => String.fromCharCode(65 + i);

/** Position 1 -> "AA01", 99 -> "AA99", 100 -> "AB01". */
export function admissionNoAt(year: number, pos: number, prefix = ADMISSION_PREFIX): string {
  const n = pos - 1;
  const block = Math.floor(n / PER_BLOCK);
  const serial = (n % PER_BLOCK) + 1;
  return `${prefix}${String(year % 100).padStart(2, "0")}${letter(Math.floor(block / 26))}${letter(block % 26)}${String(serial).padStart(2, "0")}`;
}

/** Inverse of admissionNoAt for this prefix and year; null when the number is not in this style. */
export function admissionPosOf(no: string, year: number, prefix = ADMISSION_PREFIX): number | null {
  const m = new RegExp(`^${prefix}${String(year % 100).padStart(2, "0")}([A-Z])([A-Z])(\\d{2})$`).exec(no);
  if (!m) return null;
  const serial = Number(m[3]);
  if (serial < 1) return null;
  return ((m[1].charCodeAt(0) - 65) * 26 + (m[2].charCodeAt(0) - 65)) * PER_BLOCK + serial;
}

// Self-check: run with `npx tsx src/lib/admission-no.ts`
if (require.main === module) {
  const assert = require("assert");
  assert.equal(admissionNoAt(2026, 1), "AAAY26AA01");
  assert.equal(admissionNoAt(2026, 99), "AAAY26AA99");
  assert.equal(admissionNoAt(2026, 100), "AAAY26AB01");
  assert.equal(admissionNoAt(2026, 8 * 99 + 25), "AAAY26AI25"); // last imported student
  assert.equal(admissionNoAt(2026, 8 * 99 + 26), "AAAY26AI26"); // the next one
  assert.equal(admissionNoAt(2026, 9 * 99), "AAAY26AI99");
  assert.equal(admissionNoAt(2026, 9 * 99 + 1), "AAAY26AJ01");
  assert.equal(admissionNoAt(2027, 1), "AAAY27AA01");
  for (const pos of [1, 98, 99, 100, 817, 818, 3000, 66000]) assert.equal(admissionPosOf(admissionNoAt(2026, pos), 2026), pos);
  assert.equal(admissionPosOf("ADM2026V001", 2026), null);
  assert.equal(admissionPosOf("AAAY25AA05", 2026), null); // other year
  console.log("admission-no ok");
}
