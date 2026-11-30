// Self-check for src/lib/attendance-edit.ts. Run with: npx tsx scripts/attendance-edit.check.ts
import assert from "node:assert";
import { applyEdit } from "../src/lib/attendance-edit";

const rec = { status: "LATE", checkInTime: "09:40", checkOutTime: null as string | null, note: null as string | null };
const ok = (r: ReturnType<typeof applyEdit>) => { assert.ok("data" in r, JSON.stringify(r)); return (r as any).data; };
const bad = (r: ReturnType<typeof applyEdit>, text: string) => { assert.ok("error" in r, "expected an error"); assert.match((r as any).error, new RegExp(text)); };

assert.deepEqual(ok(applyEdit(rec, { status: "PRESENT" })), { status: "PRESENT", checkInTime: "09:40", checkOutTime: null, note: null }); // fix a wrong Late
assert.equal(ok(applyEdit(rec, { checkInTime: "08:15" })).checkInTime, "08:15");
assert.equal(ok(applyEdit(rec, { checkOutTime: "13:30" })).checkOutTime, "13:30");
assert.equal(ok(applyEdit({ ...rec, checkOutTime: "13:30" }, { checkOutTime: "" })).checkOutTime, null); // blank clears it
assert.deepEqual(ok(applyEdit({ ...rec, checkOutTime: "13:30" }, { status: "ABSENT" })), { status: "ABSENT", checkInTime: null, checkOutTime: null, note: null }); // times cleared
bad(applyEdit(rec, { checkOutTime: "09:40" }), "after the check-in");   // same minute
bad(applyEdit(rec, { checkOutTime: "09:00" }), "after the check-in");
bad(applyEdit({ ...rec, checkInTime: null }, { checkOutTime: "13:30" }), "check-in time before");
bad(applyEdit(rec, { checkInTime: "25:00" }), "look like");
bad(applyEdit(rec, { checkInTime: "9:40" }), "look like");
bad(applyEdit(rec, { status: "WAT" }), "valid status");
assert.equal(ok(applyEdit(rec, { note: "  came late, bus broke down  " })).note, "came late, bus broke down");
assert.equal(ok(applyEdit({ ...rec, note: "x" }, { note: "" })).note, null);
console.log("attendance-edit ok");
