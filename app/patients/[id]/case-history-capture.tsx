"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Mark from "@/app/mark";
import { ImageIcon, MicIcon, StopIcon } from "@/app/icons";
import { prepareImageForUpload } from "@/lib/image-for-upload";
import { useDictation } from "@/lib/use-dictation";
import SeenAtChip, { useSeenAt } from "@/app/seen-at-chip";
import EntrySeenChip from "./entry-seen-chip";
import { clerkingFormatFor } from "@/lib/specialty/clerking";

/** No one dictates a clerking for 15 minutes on purpose — this is only the "forgotten and left
 *  open" backstop, generous enough to never interrupt a real one. */
const MAX_SECONDS = 900;

/**
 * Getting the admission clerking note into the app, the one time it is needed per patient.
 *
 * Two ways in, both landing on /api/entries/case-history: photograph the sheet, or dictate it.
 * Nothing forces it — a patient can and does get created before the clerking is finished, and
 * the card simply stays "Not recorded" until it is.
 */
export default function CaseHistoryCapture({
  patientId,
  savedHref,
  variant = "menu",
  specialty,
  sex,
}: {
  patientId: string;
  /** The unit's department. Picks the "speak" variant's format list — the same examination
   *  cards the workspace walks (lib/specialty/clerking.ts); unset reads as general surgery. */
  specialty?: string | null;
  /** The patient's recorded sex — a recorded male's list drops the menstrual step. */
  sex?: string | null;
  /** "menu" — the collapsible photo/dictate control used on the patient page.
   *  "speak" — a dedicated dictation panel: the clerking format checklist beside one big
   *  Speak button, no photo option, no collapsing. Used on the new-clerking screen. */
  variant?: "menu" | "speak";
  /** Where to go once something has been saved. On the patient page this is unset — it just
   *  refreshes in place; on the clerking screen it carries the resident on to the patient. */
  savedHref?: string;
}) {
  const router = useRouter();
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const [showPhotoChoices, setShowPhotoChoices] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  // The photographed history just saved, for its time chip (changed after, not before).
  const [photoRead, setPhotoRead] = useState<{ entryId: string; at: string } | null>(null);

  const seen = useSeenAt();
  const { status, recording, message, setMessage, start: startDictation, stop: stopRecording } =
    useDictation({
      kind: "case-history",
      url: "/api/entries/case-history",
      label: "Case history",
      patientId,
      maxSeconds: MAX_SECONDS,
      fields: seen.fields,
      rejectionMessage: (data) =>
        typeof data.error === "string" ? data.error : "Could not save the case history.",
      onResult: (data) => {
        const n = Array.isArray(data.observations) ? data.observations.length : 0;
        if (savedHref) {
          router.push(savedHref);
        } else {
          router.refresh();
        }
        return typeof data.error === "string"
          ? data.error
          : n === 0
            ? "Saved, but nothing structured was found in it."
            : `Saved — ${n} ${n === 1 ? "item" : "items"} recorded, including any plan mentioned.`;
      },
    });

  function startRecording() {
    setPhotoRead(null);
    seen.start();
    void startDictation();
  }

  async function uploadPhoto(file: File) {
    setPhotoBusy(true);
    setMessage(null);
    setPhotoRead(null);
    try {
      // A library image can be HEIC or too large for the request. The camera and library paths
      // meet here so they receive the same conversion and the server always sees a supported
      // file.
      const photo = await prepareImageForUpload(file);
      const form = new FormData();
      form.append("patient_id", patientId);
      form.append("photo", photo);
      // So a retried photo upload is not read and stored twice.
      form.append("client_uuid", crypto.randomUUID());
      const res = await fetch("/api/entries/case-history", { method: "POST", body: form });
      const data = await res.json();
      setPhotoBusy(false);

      if (!res.ok) {
        setMessage(data.error ?? "Could not save the case history.");
        return;
      }
      if (typeof data.entry_id === "string") setPhotoRead({ entryId: data.entry_id, at: new Date().toISOString() });
      const n = data.observations?.length ?? 0;
      setMessage(
        data.error ??
          (n === 0
            ? "Saved, but nothing structured was found in it."
            : `Saved — ${n} ${n === 1 ? "item" : "items"} recorded, including any plan mentioned.`)
      );
      if (savedHref) {
        router.push(savedHref);
      } else {
        router.refresh();
      }
    } catch {
      setPhotoBusy(false);
      setMessage("No connection. Nothing was saved.");
    }
  }

  const busy = status !== "idle" || photoBusy;

  if (variant === "speak") {
    return (
      <div className="mt-2">
        <p className="px-1 text-footnote leading-relaxed text-muted">
          Speak the clerking straight down this list — in your own words, in any order. Each part
          is transcribed and sorted into its card for you to check. Nothing here is compulsory;
          say what applies.
        </p>

        <ol className="ios-group mt-3 divide-y divide-line">
          {/* What a full clerking covers on this unit, in the order it is taken — dictate
              straight down it. Mirrors the workspace's card walk so a spoken note sorts cleanly. */}
          {clerkingFormatFor(specialty, sex).map((s, i) => (
            <li key={s.title} className="flex gap-3 px-4 py-2.5">
              <span className="text-footnote font-semibold tabular-nums text-muted">{i + 1}</span>
              <span>
                <span className="text-subhead font-semibold">{s.title}</span>
                <span className="mt-0.5 block text-footnote leading-relaxed text-muted">{s.hint}</span>
              </span>
            </li>
          ))}
        </ol>

        <button
          type="button"
          onClick={recording ? stopRecording : startRecording}
          disabled={status === "working" || status === "starting" || photoBusy}
          className={
            "mt-3 flex w-full items-center justify-center gap-2 rounded-[12px] px-4 py-3.5 text-callout font-semibold disabled:opacity-50 " +
            (recording ? "bg-recording text-white" : "bg-accent text-accent-ink")
          }
        >
          {recording ? (
            <StopIcon className="h-5 w-5 shrink-0" />
          ) : status === "working" ? (
            <Mark className="h-5 w-5 shrink-0" spinning />
          ) : (
            <MicIcon className="h-5 w-5 shrink-0" />
          )}
          {recording
            ? "Stop and save"
            : status === "starting"
              ? "Starting…"
              : status === "working"
                ? "Working…"
                : "Speak the clerking"}
        </button>

        {recording && (
          <>
            <p className="mt-2 text-center text-footnote text-critical-fg">
              Recording — scroll the list as you go. Tap stop when done.
            </p>
            <div className="mt-2">
              <SeenAtChip {...seen.chip} />
            </div>
          </>
        )}
        {message && <p className="mt-3 text-footnote text-muted">{message}</p>}
        {photoRead && (
          <div className="mt-2">
            <EntrySeenChip key={photoRead.entryId} entryId={photoRead.entryId} recordedAt={photoRead.at} />
          </div>
        )}
      </div>
    );
  }

  // On the patient page: one row, two ways in, under the Build link. The fold-out it used to
  // sit in ("Add case history ›", a sentence explaining it, then "Add later") was a third
  // layer saying what the card's own "Not recorded" already said.
  return (
    <div className="border-t border-line px-4 py-3">
      <div className="grid grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={recording ? stopRecording : startRecording}
          disabled={status === "working" || status === "starting" || photoBusy}
          className={
            "flex items-center justify-center gap-1.5 rounded-[10px] px-3 py-3 text-subhead font-medium disabled:opacity-50 " +
            (recording ? "bg-recording text-white" : "bg-accent text-accent-ink")
          }
        >
          {recording ? (
            <StopIcon className="h-[18px] w-[18px]" />
          ) : status === "working" ? (
            <Mark className="h-[18px] w-[18px]" spinning />
          ) : (
            <MicIcon className="h-[18px] w-[18px]" />
          )}
          {recording
            ? "Stop"
            : status === "starting"
              ? "Starting…"
              : status === "working"
                ? "Working…"
                : "Speak"}
        </button>

        <button
          type="button"
          onClick={() => setShowPhotoChoices((shown) => !shown)}
          disabled={busy}
          aria-expanded={showPhotoChoices}
          className="flex items-center justify-center gap-1.5 rounded-[10px] border border-line bg-card px-3 py-3 text-subhead font-medium disabled:opacity-50"
        >
          <ImageIcon className="h-[18px] w-[18px]" />
          Add photo
        </button>

        {recording && (
          <div className="col-span-2">
            <SeenAtChip {...seen.chip} />
          </div>
        )}

        {showPhotoChoices && (
          <div className="col-span-2 grid grid-cols-2 gap-2.5 rounded-[10px] bg-chip/50 p-2.5">
            <button
              type="button"
              onClick={() => cameraInputRef.current?.click()}
              disabled={busy}
              className="rounded-lg bg-card px-3 py-2.5 text-subhead font-medium disabled:opacity-50"
            >
              Take picture
            </button>
            <button
              type="button"
              onClick={() => uploadInputRef.current?.click()}
              disabled={busy}
              className="rounded-lg bg-card px-3 py-2.5 text-subhead font-medium disabled:opacity-50"
            >
              Upload photo
            </button>
          </div>
        )}

        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void uploadPhoto(file);
            e.target.value = "";
          }}
        />

        <input
          ref={uploadInputRef}
          type="file"
          // No capture attribute: on a phone this opens the system chooser, including the
          // photo library, while the Photograph button above deliberately opens the camera.
          accept="image/*,image/heic,image/heif"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void uploadPhoto(file);
            e.target.value = "";
          }}
        />
      </div>

      {message && <p className="mt-3 text-footnote text-muted">{message}</p>}
        {photoRead && (
          <div className="mt-2">
            <EntrySeenChip key={photoRead.entryId} entryId={photoRead.entryId} recordedAt={photoRead.at} />
          </div>
        )}

    </div>
  );
}
