"use client";

import { useState, useTransition } from "react";
import SeenAtChip from "@/app/seen-at-chip";
import { setNoteSeenAt } from "./actions";

/** When today's round was seen — what the printed sheet shows (patch 0121). The same value on
 *  the note builder and the print page; "Now" clears it back to the time the sheet is printed. */
export default function NoteSeenChip({ patientId, seenAt }: { patientId: string; seenAt: string | null }) {
  const [value, setValue] = useState(seenAt);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  return (
    <div className="flex flex-col gap-1">
      <SeenAtChip
        verb="Round seen"
        value={value}
        disabled={pending}
        onChange={(iso) => {
          const before = value;
          setValue(iso);
          setError(null);
          start(async () => {
            const res = await setNoteSeenAt(patientId, iso);
            if (!res.ok) {
              setValue(before);
              setError(res.error ?? "Couldn't save the time.");
            }
          });
        }}
      />
      {error && <p role="status" className="text-footnote text-critical-fg">{error}</p>}
    </div>
  );
}
