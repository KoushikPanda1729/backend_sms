// Self-check for src/lib/rfid.ts. Run with: npx tsx scripts/rfid.check.ts
import assert from "node:assert";
import { cardCandidates, istNow, processScan, type ScanDeps } from "../src/lib/rfid";

// card numbers: raw UID in hex -> decimal, both byte orders; or a plain card number
assert.deepEqual(cardCandidates({ uid: "20DEA1D3" }), [BigInt("0x20DEA1D3").toString(), BigInt("0xD3A1DE20").toString()]);
assert.deepEqual(cardCandidates({ uid: "20 de a1 d3" }), cardCandidates({ uid: "20DEA1D3" })); // spaces, any case
assert.deepEqual(cardCandidates({ card: "551243219" }), ["551243219"]);
assert.deepEqual(cardCandidates({ uid: "zz" }), []);
assert.deepEqual(cardCandidates({ uid: "ABC" }), []); // odd length
assert.deepEqual(cardCandidates({ uid: "AABBBBAA" }), [BigInt("0xAABBBBAA").toString()]); // palindrome: one candidate

// India time: 2026-11-07 03:30 UTC is 09:00 IST the same day; 19:00 UTC is 00:30 IST the NEXT day
assert.deepEqual(istNow(new Date("2026-11-07T03:30:00Z")), { date: "2026-11-07", time: "09:00" });
assert.deepEqual(istNow(new Date("2026-11-07T19:00:00Z")), { date: "2026-11-08", time: "00:30" });

// scans, against a fake store
type Rec = { status: string; checkInTime: string | null; checkOutTime?: string | null };
function store(over: Partial<{ active: boolean; rec: Rec | null }> = {}) {
  const saved: unknown[] = [];
  const outs: unknown[] = [];
  const deps: ScanDeps = {
    lateAfter: "09:00",
    findStudent: async (c) => (c.includes("111111") ? { id: "s1", name: "Aahil Laskar", active: over.active ?? true } : null),
    findRecord: async () => over.rec ?? null,
    save: async (...a) => void saved.push(a),
    saveCheckout: async (...a) => void outs.push(a),
  };
  return { deps, saved, outs };
}
const day = { date: "2026-11-07", time: "08:15" };
(async () => {
  let t = store();
  let r = await processScan(t.deps, ["111111"], day);
  assert.equal(r.result, "PRESENT"); assert.equal(r.line1, "AAHIL LASKAR"); assert.equal(r.line2, "PRESENT 08:15");
  assert.deepEqual(t.saved, [["s1", "2026-11-07", "PRESENT", "08:15"]]);

  r = await processScan(store().deps, ["111111"], { date: "2026-11-07", time: "09:00" });
  assert.equal(r.result, "PRESENT"); // exactly at the cutoff is still on time
  r = await processScan(store().deps, ["111111"], { date: "2026-11-07", time: "09:01" });
  assert.equal(r.result, "LATE"); assert.equal(r.line2, "LATE 09:01");

  t = store({ rec: { status: "PRESENT", checkInTime: "08:15" } });
  r = await processScan(t.deps, ["111111"], { date: "2026-11-07", time: "08:20" });
  assert.equal(r.result, "DUPLICATE"); assert.equal(r.line2, "ALREADY IN 08:15"); assert.equal(t.saved.length, 0); assert.equal(t.outs.length, 0); // 5 minutes later = a double tap, nothing changed

  // 30 minutes or more after the check-in = CHECK-OUT
  t = store({ rec: { status: "PRESENT", checkInTime: "08:15" } });
  r = await processScan(t.deps, ["111111"], { date: "2026-11-07", time: "08:44" });
  assert.equal(r.result, "DUPLICATE"); // 29 minutes: still a double tap
  r = await processScan(t.deps, ["111111"], { date: "2026-11-07", time: "08:45" });
  assert.equal(r.result, "OUT"); assert.equal(r.line2, "OUT 08:45"); assert.deepEqual(t.outs, [["s1", "2026-11-07", "08:45"]]); assert.equal(t.saved.length, 0);
  t = store({ rec: { status: "LATE", checkInTime: "09:40", checkOutTime: "13:30" } });
  r = await processScan(t.deps, ["111111"], { date: "2026-11-07", time: "14:05" });
  assert.equal(r.result, "OUT"); assert.equal(r.line2, "OUT 14:05"); assert.equal(t.outs.length, 1); // a later tap replaces the leaving time

  // marked present by hand (no time): the first tap sets the check-in time and keeps the teacher's status
  t = store({ rec: { status: "PRESENT", checkInTime: null } });
  r = await processScan(t.deps, ["111111"], { date: "2026-11-07", time: "09:50" });
  assert.equal(r.result, "PRESENT"); assert.deepEqual(t.saved, [["s1", "2026-11-07", "PRESENT", "09:50"]]); assert.equal(t.outs.length, 0);

  t = store({ rec: { status: "ABSENT", checkInTime: null } });
  r = await processScan(t.deps, ["111111"], day);
  assert.equal(r.result, "PRESENT"); assert.equal(t.saved.length, 1); // marked Absent by hand, but the card proves they came

  r = await processScan(store({ rec: { status: "HOLIDAY", checkInTime: null } }).deps, ["111111"], day);
  assert.equal(r.result, "HOLIDAY");
  r = await processScan(store({ active: false }).deps, ["111111"], day);
  assert.equal(r.result, "INACTIVE");
  r = await processScan(store().deps, ["999999"], day);
  assert.equal(r.result, "UNKNOWN"); assert.equal(r.line2, "REGISTERED");
  r = await processScan(store().deps, [], day);
  assert.equal(r.result, "UNKNOWN");
  assert.ok((await processScan(store().deps, ["111111"], day)).line1.length <= 16);
  console.log("rfid ok");
})();
