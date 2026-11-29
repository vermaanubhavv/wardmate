"use client";

import { useState, useTransition } from "react";
import { fromIstInput, toIstInput } from "@/lib/format-date";
import { setNoteSeenAt } from "./actions";

/** "Date and time seen" — what the printed sheet shows, set before printing because a round is
 *  often seen at one time and typed later. The entry's own recorded_at is never touched. */
export default function SeenAtField({ patientId, seenAt }: { patientId: string; seenAt: string | null }) {
  const [value, setValue] = useState(toIstInput(seenAt));
  const [note, setNote] = useState<{ text: string; saved: boolean } | null>(null);
  const [pending, start] = useTransition();

  const save = (v: string) => {
    setValue(v);
    start(async () => {
      const res = await setNoteSeenAt(patientId, fromIstInput(v));
      setNote(res.ok ? { text: v ? "Saved. Printed on the sheet." : "Cleared. The sheet prints the current time.", saved: true } : { text: res.error ?? "Couldn't save.", saved: false });
    });
  };

  return (
    <div className="ios-group rounded-[10px] bg-card px-4 pb-3.5 pt-3">
      <label htmlFor="note-seen-at" className="mb-1.5 block text-footnote text-muted">
        Date and time seen
      </label>
      <div className="flex gap-2">
        <input
          id="note-seen-at"
          type="datetime-local"
          value={value}
          onChange={(e) => save(e.target.value)}
          className="field min-w-0 flex-1 text-subhead tabular-nums"
        />
        <button type="button" onClick={() => save(toIstInput(new Date().toISOString()))} disabled={pending} className="btn btn-secondary">
          Now
        </button>
      </div>
      <p className={`mt-1.5 text-footnote ${note?.saved ? "text-accent" : note ? "text-critical-fg" : "text-muted"}`} role="status">
        {note?.text ?? "Printed on the sheet. The time it was typed is kept on the record as well."}
      </p>
    </div>
  );
}
