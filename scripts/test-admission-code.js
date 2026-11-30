// Self-check for classAdmissionCode (backend/src/routes/students.ts). Run: node scripts/test-admission-code.js
// Not wired to a test runner — just an assert-based smoke check for this one piece of branching logic.
const assert = require("assert");

function classAdmissionCode(className) {
  const rest = className.replace(/^class\s*-?\s*/i, "").trim();
  const words = rest.split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words.map((w) => w[0]).join("") : rest.replace(/[^A-Za-z0-9]/g, "")).toUpperCase();
}

assert.strictEqual(classAdmissionCode("Class V"), "V");
assert.strictEqual(classAdmissionCode("Class XII"), "XII");
assert.strictEqual(classAdmissionCode("Class - Pre Nursery"), "PN");
assert.strictEqual(classAdmissionCode("Class - Lower Nursery"), "LN");
assert.strictEqual(classAdmissionCode("Class - Upper Nursery"), "UN");
assert.strictEqual(classAdmissionCode("Coaching"), "COACHING");

console.log("classAdmissionCode: all checks passed");
