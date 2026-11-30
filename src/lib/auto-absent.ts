// "Mark Absent automatically": after a set time, students with no attendance mark for the day become Absent.
// Pure decision logic (no database) so it can be tested on its own.

export type AbsentCheck = {
  autoAbsentAt: string | null; // "HH:MM", null = switched off
  lastRunOn: string | null; // "YYYY-MM-DD" of the last run
  now: { date: string; time: string }; // India date and time
  rfidTapsToday: number; // how many card taps were recorded today
};

/** Returns null when it should run now, otherwise the reason it should not (shown in logs and tests). */
export function whyNotAbsent(c: AbsentCheck): string | null {
  if (!c.autoAbsentAt) return "switched off";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.autoAbsentAt)) return "bad time";
  if (c.lastRunOn === c.now.date) return "already ran today";
  if (c.now.time < c.autoAbsentAt) return "too early";
  if (new Date(`${c.now.date}T00:00:00Z`).getUTCDay() === 0) return "Sunday"; // weekly off
  // A day with no card taps at all is a holiday or the machine was down: marking everyone Absent would be wrong.
  if (c.rfidTapsToday < 1) return "no card taps today (holiday or machine offline)";
  return null;
}
