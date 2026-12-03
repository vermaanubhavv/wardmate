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

/** The time chip's words for a moment: "Today at 9:30 am", "Yesterday at 8:00 pm", "1 Dec at 11:40 pm" —
 *  days counted in IST. */
export function seenLabel(iso: string, now: number = Date.now()): string {
  const day = toIstInput(iso).slice(0, 10);
  const today = toIstInput(new Date(now).toISOString()).slice(0, 10);
  const yesterday = toIstInput(new Date(now - 864e5).toISOString()).slice(0, 10);
  const time = new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
  const d = day === today ? "Today" : day === yesterday ? "Yesterday" : shortDate(iso);
  return `${d} at ${time}`;
}

/** How far back a resident may set when an entry was seen ("Seen" chip, timeline edit). */
export const SEEN_MAX_DAYS = 30;

/** The line behind a back-dated entry's grey arrow: "Entered on 3 Dec at 11:15 am by Dr. Sharma".
 *  "Dr." is added unless the name already carries it; no name, no "by". */
export function enteredLine(iso: string, name: string | null | undefined): string {
  const time = new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
  const who = name?.trim();
  const by = who ? ` by ${/^dr\b\.?/i.test(who) ? who : `Dr. ${who}`}` : "";
  return `Entered on ${shortDate(iso)} at ${time}${by}`;
}
