"use client";

import { useEffect, useState } from "react";
import { keepScreens, type KeepResult } from "@/lib/keep-screens";

/** A copy this young is not fetched again. */
const FRESH_MS = 30 * 60_000;

const clock = (at: number) =>
  new Date(at).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * Keeps the whole ward on this phone: every patient's screen and discharge summary, and the
 * unit's to-do, to-check and handover — so a resident who walks into a corridor with no signal
 * can open any of them, not only the ones they happened to open earlier.
 *
 * Runs while the ward list is open and there is signal, a screen at a time, and says how far
 * it has got: "is the ward on my phone?" has to be answerable before the signal goes.
 *
 * ponytail: a copy is refetched once it is 30 minutes old, whether or not the patient changed.
 * If that proves heavy on a weak connection, have the ward list carry each patient's
 * last-changed time and refetch only what moved.
 */
export default function KeepWard({ patientIds }: { patientIds: string[] }) {
  const [state, setState] = useState<KeepResult | null>(null);
  const [running, setRunning] = useState(false);
  const ids = patientIds.join(",");

  useEffect(() => {
    const urls = [
      ...ids.split(",").filter(Boolean).flatMap((id) => [`/patients/${id}`, `/patients/${id}/discharge`]),
      "/todo",
      "/confirm",
      "/handover",
    ];
    const stop = new AbortController();
    const run = () => {
      const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
      if (!navigator.onLine || saveData || stop.signal.aborted) return;
      setRunning(true);
      void keepScreens(urls, { maxAgeMs: FRESH_MS, signal: stop.signal, onProgress: setState }).then((r) => {
        if (stop.signal.aborted) return;
        setState(r);
        setRunning(false);
      });
    };
    // After the ward list itself has had the connection.
    const timer = setTimeout(run, 5000);
    window.addEventListener("online", run);
    return () => {
      stop.abort();
      clearTimeout(timer);
      window.removeEventListener("online", run);
    };
  }, [ids]);

  if (!state || state.total === 0) return null;
  const all = state.kept === state.total;
  return (
    <p className="px-4 pb-2 pt-3 text-center text-caption text-muted" aria-live="polite">
      {running && !all
        ? `Saving the ward on this phone — ${state.kept} of ${state.total} screens`
        : all && state.oldest !== null
          ? `The whole ward is saved on this phone, as of ${clock(state.oldest)}`
          : `${state.kept} of ${state.total} screens saved on this phone — the rest need signal`}
    </p>
  );
}
