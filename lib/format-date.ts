/** The two ways the app writes a moment for a doctor in India: "9 Oct" and "9 Oct, 2:05 pm". */

const SHORT_DATE = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
});

const DATE_TIME = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

export const shortDate = (when: string | number | Date) => SHORT_DATE.format(new Date(when));
export const dateTime = (when: string | number | Date) => DATE_TIME.format(new Date(when));

/** Whole hours left of a `windowHours` grace period that started at `since` (the full window
 *  when it has no start), never below zero. */
export function hoursLeft(since: string | null, windowHours: number): number {
  if (!since) return windowHours;
  const remaining = windowHours - (Date.now() - new Date(since).getTime()) / 3_600_000;
  return Math.max(0, Math.ceil(remaining));
}

/** A moment as an `<input type="datetime-local">` value in IST ("2026-11-25T09:30"). India keeps
 *  no daylight saving, so a fixed +5:30 shift is exact. Empty for no moment. */
export function toIstInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : new Date(t + 330 * 60_000).toISOString().slice(0, 16);
}

/** The reverse: a datetime-local value, read as IST, back to an ISO instant. Null when empty or
 *  not a real date. */
export function fromIstInput(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const t = Date.parse(`${value}:00+05:30`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}
