// Rules for an admin correcting one attendance record. Pure logic (no database) so it can be tested on its own.
export const STATUSES = ["PRESENT", "LATE", "ABSENT", "LEAVE", "HALF_DAY", "HOLIDAY"] as const;
export type EditStatus = (typeof STATUSES)[number];

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/; // 24-hour HH:MM
type Rec = { status: string; checkInTime: string | null; checkOutTime: string | null; note: string | null };
export type EditInput = { status?: string; checkInTime?: string | null; checkOutTime?: string | null; note?: string | null };

/** Returns the values to save, or an error message to show the admin. A blank time ("" or null) clears it. */
export function applyEdit(rec: Rec, input: EditInput): { error: string } | { data: Rec } {
  const status = input.status ?? rec.status;
  if (!(STATUSES as readonly string[]).includes(status)) return { error: "Choose a valid status" };

  const clean = (v: string | null | undefined, old: string | null) => (v === undefined ? old : v === "" || v === null ? null : v.trim());
  let checkIn = clean(input.checkInTime, rec.checkInTime);
  let checkOut = clean(input.checkOutTime, rec.checkOutTime);
  // Absent / Leave / Holiday have no arrival or leaving time.
  if (["ABSENT", "LEAVE", "HOLIDAY"].includes(status)) {
    checkIn = null;
    checkOut = null;
  }
  if (checkIn && !TIME.test(checkIn)) return { error: "Check-in time must look like 08:15" };
  if (checkOut && !TIME.test(checkOut)) return { error: "Check-out time must look like 13:30" };
  if (checkOut && !checkIn) return { error: "Add a check-in time before a check-out time" };
  if (checkIn && checkOut && checkOut <= checkIn) return { error: "Check-out must be after the check-in" };

  const note = input.note === undefined ? rec.note : (input.note ?? "").trim().slice(0, 200) || null;
  return { data: { status, checkInTime: checkIn, checkOutTime: checkOut, note } };
}
