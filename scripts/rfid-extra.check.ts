// Self-check for resolveTapTime, sortTaps and whyNotAbsent. Run with: npx tsx scripts/rfid-extra.check.ts
import assert from "node:assert";
import { resolveTapTime, sortTaps } from "../src/lib/rfid";
import { whyNotAbsent } from "../src/lib/auto-absent";

const NOW = Date.parse("2026-11-09T04:00:00Z"); // a Monday, 09:30 in India
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// tap time
assert.equal(resolveTapTime(sec("2026-11-09T03:00:00Z"), NOW).toISOString(), "2026-11-09T03:00:00.000Z"); // an hour ago: trusted
assert.equal(resolveTapTime(sec("2026-11-09T04:00:30Z"), NOW).toISOString(), "2026-11-09T04:00:30.000Z"); // 30 s ahead: clock drift, trusted
assert.equal(resolveTapTime(sec("2026-11-09T05:00:00Z"), NOW).getTime(), NOW); // an hour in the future: ignored
assert.equal(resolveTapTime(sec("2026-11-01T00:00:00Z"), NOW).getTime(), NOW); // 8 days old: ignored
assert.equal(resolveTapTime(0, NOW).getTime(), NOW); // machine did not know the time
assert.equal(resolveTapTime("12345", NOW).getTime(), NOW);
assert.equal(resolveTapTime(undefined, NOW).getTime(), NOW);
assert.equal(resolveTapTime(1.5, NOW).getTime(), NOW);

// batch order
const order = sortTaps([{ id: "c", at: 300 }, { id: "x" }, { id: "a", at: 100 }, { id: "z", at: 0 }, { id: "b", at: 200 }]).map((t: any) => t.id);
assert.deepEqual(order, ["a", "b", "c", "x", "z"]);

// auto absent
const base = { autoAbsentAt: "10:30", lastRunOn: "2026-11-07", now: { date: "2026-11-09", time: "10:31" }, rfidTapsToday: 120 };
assert.equal(whyNotAbsent(base), null); // Monday, after the time, taps exist -> run
assert.equal(whyNotAbsent({ ...base, autoAbsentAt: null }), "switched off");
assert.equal(whyNotAbsent({ ...base, autoAbsentAt: "25:99" }), "bad time");
assert.equal(whyNotAbsent({ ...base, lastRunOn: "2026-11-09" }), "already ran today");
assert.equal(whyNotAbsent({ ...base, now: { date: "2026-11-09", time: "10:29" } }), "too early");
assert.equal(whyNotAbsent({ ...base, now: { date: "2026-11-09", time: "10:30" } }), null); // exactly at the time runs
assert.equal(whyNotAbsent({ ...base, now: { date: "2026-11-08", time: "11:00" } }), "Sunday");
assert.match(whyNotAbsent({ ...base, rfidTapsToday: 0 }) ?? "", /no card taps/);
console.log("rfid-extra ok");
