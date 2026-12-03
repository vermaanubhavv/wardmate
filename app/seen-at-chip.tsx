"use client";

import { useCallback, useRef, useState } from "react";
import { Clock } from "lucide-react";
import { fromIstInput, seenLabel, SEEN_MAX_DAYS, toIstInput } from "@/lib/format-date";

/** The unit's two rounds, in IST wall-clock hours: 8 am and 8 pm. Offered only once passed.
 *  ponytail: fixed for every unit; make them a unit setting if rounds differ much. */
const MORNING_ROUND_HOUR = 8;
const EVENING_ROUND_HOUR = 20;

/** An IST hour today (`daysBack` 0) or earlier, as an ISO instant. */
function istAt(hour: number, daysBack: number, now: number): string {
  const day = toIstInput(new Date(now - daysBack * 864e5).toISOString()).slice(0, 10);
  return fromIstInput(`${day}T${String(hour).padStart(2, "0")}:00`) as string;
}

/**
 * "Today at 9:30 am" — when an entry was actually seen or done, set before (or after) it is
 * saved, because a patient is often seen at one time and entered later. A tap opens the usual
 * answers, with the phone's own picker for anything else. `value` null means "now".
 */
export default function SeenAtChip({
  value,
  onChange,
  disabled = false,
}: {
  value: string | null;
  onChange: (iso: string | null) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  // The clock as of the last tap, so the list and label stay still while it is open.
  const [now, setNow] = useState(() => Date.now());

  const options: { label: string; iso: string | null; hint: string }[] = [
    { label: "Now", iso: null, hint: seenLabel(new Date(now).toISOString(), now).split(" at ")[1] },
  ];
  const morning = istAt(MORNING_ROUND_HOUR, 0, now);
  if (Date.parse(morning) < now) options.push({ label: "This morning’s round", iso: morning, hint: seenLabel(morning, now) });
  // Today's evening round once it has happened, otherwise last evening's.
  const eveningToday = istAt(EVENING_ROUND_HOUR, 0, now);
  const evening = Date.parse(eveningToday) < now ? eveningToday : istAt(EVENING_ROUND_HOUR, 1, now);
  options.push({
    label: evening === eveningToday ? "This evening’s round" : "Last evening’s round",
    iso: evening,
    hint: seenLabel(evening, now),
  });

  const pick = (iso: string | null) => {
    onChange(iso);
    setOpen(false);
    setPicking(false);
  };

  return (
    <div className="flex flex-col items-start gap-2">
      <button
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-label={`When this was seen: ${seenLabel(value ?? new Date(now).toISOString(), now)}. Change`}
        onClick={() => {
          setNow(Date.now());
          setOpen((o) => !o);
        }}
        className="tap inline-flex items-center gap-1.5 rounded-full border border-accent bg-card px-3 py-1.5 text-subhead font-semibold tabular-nums text-accent active:opacity-70 disabled:opacity-50"
      >
        <Clock className="h-4 w-4" strokeWidth={2} aria-hidden />
        {seenLabel(value ?? new Date(now).toISOString(), now)}
      </button>

      {open && (
        <div className="w-full rounded-[14px] bg-card p-1.5 shadow-[0_10px_30px_rgba(0,0,0,0.18),0_0_0_0.5px_rgba(0,0,0,0.06)]">
          {options.map((o, i) => {
            const selected = o.iso === value || (o.iso === null && value === null);
            return (
              <button
                key={o.label}
                type="button"
                onClick={() => pick(o.iso)}
                className={
                  "flex w-full items-center justify-between rounded-[9px] px-2.5 py-2.5 text-left text-subhead active:bg-chip " +
                  (i > 0 ? "border-t border-line/60 " : "") +
                  (selected ? "font-semibold text-accent" : "")
                }
              >
                {o.label}
                <span className={"text-footnote tabular-nums " + (selected ? "text-accent" : "text-muted")}>
                  {o.hint}
                  {selected ? " ✓" : ""}
                </span>
              </button>
            );
          })}
          {picking ? (
            <div className="flex flex-col gap-2 border-t border-line/60 px-2.5 py-2.5">
              <label className="flex flex-col gap-1 text-footnote text-muted">
                Date and time
                <input
                  type="datetime-local"
                  autoFocus
                  value={draft}
                  min={toIstInput(new Date(now - SEEN_MAX_DAYS * 864e5).toISOString())}
                  max={toIstInput(new Date(now).toISOString())}
                  onChange={(e) => setDraft(e.target.value)}
                  className="field text-subhead tabular-nums text-foreground"
                />
              </label>
              {draftError && <p className="text-footnote text-critical-fg">{draftError}</p>}
              <button
                type="button"
                onClick={() => {
                  const iso = fromIstInput(draft);
                  if (!iso) return setDraftError("Pick a date and a time.");
                  if (Date.parse(iso) > Date.now() + 60_000) return setDraftError("That time hasn't happened yet.");
                  if (Date.parse(iso) < Date.now() - SEEN_MAX_DAYS * 864e5)
                    return setDraftError(`Pick a time in the last ${SEEN_MAX_DAYS} days.`);
                  pick(iso);
                }}
                className="btn btn-primary"
              >
                Use this time
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setDraft(toIstInput(value ?? new Date().toISOString()));
                setDraftError(null);
                setPicking(true);
              }}
              className="flex w-full items-center justify-between rounded-[9px] border-t border-line/60 px-2.5 py-2.5 text-left text-subhead active:bg-chip"
            >
              Pick a date and time…
              <span className="text-muted">›</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The "Seen" time for a recording, for a recorder built on useDictation: `start()` when the mic
 * opens (that moment is the default, so a take sent later from the no-signal queue still files
 * at when it was said), `chip` for the RecordingSheet, `fields()` for the upload.
 */
export function useSeenAt() {
  const [value, setValue] = useState<string | null>(null);
  const valueRef = useRef<string | null>(null);
  const startedRef = useRef<string | null>(null);
  const onChange = useCallback((iso: string | null) => {
    valueRef.current = iso;
    setValue(iso);
  }, []);
  const start = useCallback(() => {
    startedRef.current = new Date().toISOString();
    onChange(null);
  }, [onChange]);
  const fields = useCallback((): Record<string, string> => {
    const at = valueRef.current ?? startedRef.current;
    return at ? { recorded_at: at } : {};
  }, []);
  return { chip: { value, onChange }, start, fields };
}
