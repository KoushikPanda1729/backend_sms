// RFID attendance: turns a card tap into an attendance mark. Pure logic (no database) so it can be tested on its own.

/** Card numbers a raw UID can be stored as: the UID bytes read as one number, big-endian and little-endian (the old
 *  system and different readers disagree on the order, so both are tried). Decimal strings. */
export function cardCandidates(input: { uid?: string; card?: string }): string[] {
  if (input.card && /^\d{6,20}$/.test(input.card)) return [input.card];
  const hex = (input.uid ?? "").replace(/[^0-9a-fA-F]/g, "");
  if (hex.length < 8 || hex.length % 2 !== 0 || hex.length > 20) return [];
  const bytes = hex.match(/../g)!;
  const big = BigInt("0x" + bytes.join("")).toString();
  const little = BigInt("0x" + [...bytes].reverse().join("")).toString();
  return big === little ? [big] : [big, little];
}

export type ScanResultKind = "PRESENT" | "LATE" | "OUT" | "DUPLICATE" | "UNKNOWN" | "INACTIVE" | "HOLIDAY";

/** A tap this many minutes (or more) after the check-in counts as a CHECK-OUT; sooner is just a double tap. */
export const CHECKOUT_AFTER_MIN = 30;
const minutesOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export type ScanResult = { result: ScanResultKind; line1: string; line2: string; studentName?: string; time: string };

export type ScanDeps = {
  findStudent(candidates: string[]): Promise<{ id: string; name: string; active: boolean } | null>;
  findRecord(studentId: string, date: string): Promise<{ status: string; checkInTime: string | null; checkOutTime?: string | null } | null>;
  save(studentId: string, date: string, status: "PRESENT" | "LATE" | "HALF_DAY", time: string): Promise<void>; // check-in
  saveCheckout(studentId: string, date: string, time: string): Promise<void>;
  lateAfter: string; // "HH:MM"
};

const lcd = (s: string) => s.toUpperCase().slice(0, 16); // the machine's screen is 16 characters wide

/** date "YYYY-MM-DD" and time "HH:MM" of `now` in India (the server's own clock is not trusted to be in IST). */
export function istNow(now = new Date()): { date: string; time: string } {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  return { date, time: time === "24:00" ? "00:00" : time };
}

export async function processScan(deps: ScanDeps, candidates: string[], now: { date: string; time: string }): Promise<ScanResult> {
  const base = { time: now.time };
  const student = candidates.length ? await deps.findStudent(candidates) : null;
  if (!student) return { ...base, result: "UNKNOWN", line1: "CARD NOT", line2: "REGISTERED" };
  const name = lcd(student.name);
  if (!student.active) return { ...base, result: "INACTIVE", studentName: student.name, line1: name, line2: "NOT ACTIVE" };

  const rec = await deps.findRecord(student.id, now.date);
  if (rec?.status === "HOLIDAY") return { ...base, result: "HOLIDAY", studentName: student.name, line1: name, line2: "HOLIDAY" };
  if (rec && ["PRESENT", "LATE", "HALF_DAY"].includes(rec.status)) {
    if (!rec.checkInTime) {
      // Marked present by hand (Roll Call, no time): this first tap is the check-in time; the teacher's status stays.
      await deps.save(student.id, now.date, rec.status as "PRESENT" | "LATE" | "HALF_DAY", now.time);
      return { ...base, result: rec.status === "LATE" ? "LATE" : "PRESENT", studentName: student.name, line1: name, line2: `${rec.status === "HALF_DAY" ? "PRESENT" : rec.status} ${now.time}` };
    }
    if (minutesOf(now.time) - minutesOf(rec.checkInTime) < CHECKOUT_AFTER_MIN) {
      return { ...base, result: "DUPLICATE", studentName: student.name, line1: name, line2: lcd(`ALREADY IN ${rec.checkInTime}`) };
    }
    await deps.saveCheckout(student.id, now.date, now.time); // later taps just move the leaving time
    return { ...base, result: "OUT", studentName: student.name, line1: name, line2: `OUT ${now.time}` };
  }
  // No mark yet, or marked Absent / Leave by hand: the card tap proves the student is here.
  const status = now.time > deps.lateAfter ? "LATE" : "PRESENT";
  await deps.save(student.id, now.date, status, now.time);
  return { ...base, result: status, studentName: student.name, line1: name, line2: `${status} ${now.time}` };
}

// The last few cards that matched no student, so the admin can assign a new card to a student by tapping it first.
export type UnknownScan = { number: string; at: string };
const recentUnknown: UnknownScan[] = [];
export function rememberUnknown(candidates: string[]) {
  if (!candidates.length) return;
  const at = new Date().toISOString();
  const i = recentUnknown.findIndex((u) => u.number === candidates[0]);
  if (i >= 0) recentUnknown.splice(i, 1);
  recentUnknown.unshift({ number: candidates[0], at });
  recentUnknown.length = Math.min(recentUnknown.length, 8);
}
export const listUnknown = () => [...recentUnknown];

/** When a tap really happened. A machine that was offline sends the tap's own time (`at`, seconds since 1970);
 *  it is trusted only if it is not in the future and not older than 3 days, otherwise the arrival time is used. */
export function resolveTapTime(at: unknown, nowMs = Date.now()): Date {
  const n = typeof at === "number" ? at : Number.NaN;
  if (Number.isInteger(n) && n > 0 && n * 1000 <= nowMs + 60_000 && n * 1000 >= nowMs - 3 * 86_400_000) return new Date(n * 1000);
  return new Date(nowMs);
}

/** A batch is applied oldest tap first (a tap with no time counts as "now" and goes last). */
export function sortTaps<T extends { at?: unknown }>(taps: T[]): T[] {
  const key = (t: T) => (typeof t.at === "number" && t.at > 0 ? t.at : Number.MAX_SAFE_INTEGER);
  return [...taps].sort((a, b) => key(a) - key(b));
}
