"use client";

import { useRef, useState } from "react";
import { ImageIcon } from "@/app/icons";
import Mark from "@/app/mark";
import { useRouter } from "next/navigation";
import { queueItem } from "@/lib/outbox";
import EntrySeenChip from "./entry-seen-chip";

/**
 * Opens the phone camera directly at a lab report or a bedside observation chart / monitor.
 * Deliberately a plain file input with capture set, rather than a custom camera screen — the
 * phone's own camera is faster, focuses better on small print, and is the one the resident
 * already knows how to use.
 */
export default function PhotoButton({ patientId, labelled = false }: { patientId: string; labelled?: boolean }) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // The photo just read, for its time chip: read the moment it is taken, so its time is
  // changed here afterwards rather than with an extra step before the camera.
  const [read, setRead] = useState<{ entryId: string; at: string } | null>(null);

  async function upload(file: File) {
    setBusy(true);
    setMessage(null);
    setRead(null);

    // No signal: the photo waits on this phone beside the recordings and is read when the
    // connection bar sends it. Its values then land on the To check list as usual.
    const queuePhoto = async () => {
      await queueItem({ kind: "photo", url: "/api/entries/photo", patientId, photo: file, label: "Photo of a report" });
      setBusy(false);
      setMessage("No signal — the photo is saved on this phone and will be read when you are back online.");
    };
    if (!navigator.onLine) return queuePhoto();

    const form = new FormData();
    form.append("patient_id", patientId);
    form.append("photo", file);

    try {
      const res = await fetch("/api/entries/photo", { method: "POST", body: form });
      const data = await res.json();
      setBusy(false);

      if (!res.ok) {
        setMessage(data.error ?? "Could not read that photo.");
        return;
      }

      if (typeof data.entry_id === "string") setRead({ entryId: data.entry_id, at: new Date().toISOString() });
      const n = data.values?.length ?? 0;
      setMessage(
        data.error ??
          (n === 0
            ? "No values could be read from that photo."
            : `Read ${n} ${n === 1 ? "value" : "values"}${
                data.unclear ? `, ${data.unclear} unclear` : ""
              } — check them against the photo.`)
      );
      router.refresh();
    } catch {
      await queuePhoto();
    }
  }

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void upload(file);
          e.target.value = "";
        }}
      />
      {/* An icon in the bedside bar's one row; the words it used to carry are its label. On the
          Tests tab, where photographing a report is the job, the words come back. */}
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        aria-label={labelled ? undefined : busy ? "Reading the photo…" : "Photograph a report or obs chart"}
        className={
          "flex h-11 shrink-0 items-center justify-center gap-2 rounded-full border border-line bg-card text-accent active:opacity-70 disabled:opacity-50 " +
          (labelled ? "px-4 text-subhead font-medium" : "w-11")
        }
      >
        {busy ? <Mark className="h-5 w-5" spinning /> : <ImageIcon className="h-5 w-5" />}
        {labelled && (busy ? "Reading…" : "Photograph a report")}
      </button>
      {/* Hung above the bar (BottomBar's inner row is the positioned parent) so a sentence does
          not stretch the row the icon sits in. */}
      {message && (
        <div className="absolute inset-x-0 bottom-full mb-3 flex flex-col gap-2 rounded-lg bg-card px-3 py-2 text-footnote text-muted shadow-sm">
          <p role="status" className="text-center">{message}</p>
          <div className="flex items-start justify-between gap-2">
            {read ? <EntrySeenChip key={read.entryId} entryId={read.entryId} recordedAt={read.at} /> : <span />}
            <button
              type="button"
              onClick={() => {
                setMessage(null);
                setRead(null);
              }}
              className="tap shrink-0 px-1 py-1.5 font-semibold text-accent"
            >
              OK
            </button>
          </div>
        </div>
      )}
    </>
  );
}
