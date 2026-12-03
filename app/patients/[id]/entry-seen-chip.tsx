"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import SeenAtChip from "@/app/seen-at-chip";
import { setEntrySeenAt } from "./actions";

/** A saved entry's "Seen" chip: moves the entry and its values to the time picked. The time it
 *  was really entered is kept (see setEntrySeenAt) and shown beside it on the timeline. */
export default function EntrySeenChip({ entryId, recordedAt }: { entryId: string; recordedAt: string }) {
  const router = useRouter();
  const [value, setValue] = useState(recordedAt);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  return (
    <>
      <SeenAtChip
        value={value}
        disabled={pending}
        onChange={(iso) => {
          const next = iso ?? new Date().toISOString();
          setValue(next);
          setError(null);
          start(async () => {
            const res = await setEntrySeenAt(entryId, next);
            if (!res.ok) {
              setValue(recordedAt);
              setError(res.error ?? "Couldn't change the time.");
            } else router.refresh();
          });
        }}
      />
      {error && <p role="status" className="w-full text-footnote text-critical-fg">{error}</p>}
    </>
  );
}
