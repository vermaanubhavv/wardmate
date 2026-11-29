"use client";

import { useEffect } from "react";
import { keepScreens } from "@/lib/keep-screens";

/**
 * Keeps a copy of this patient's discharge summary on the phone, so it opens with no signal
 * even if it was never opened here (docs/offline-discharge.md).
 *
 * The summary is compiled on the server from the record, and the record cannot grow without
 * signal — turning speech into values needs the server — so the last compiled copy plus this
 * phone's own edits (lib/discharge-local.ts) is everything an on-phone compile could produce.
 *
 * The ward list keeps every patient's copy (app/ward/keep-ward.tsx); this one catches a
 * patient opened some other way, and brings the copy up to date after time on their screen.
 */
export default function KeepDischarge({ patientId }: { patientId: string }) {
  useEffect(() => {
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
    if (!navigator.onLine || saveData) return;
    const stop = new AbortController();
    // After the patient's own screen has had the connection to itself.
    const timer = setTimeout(
      () => void keepScreens([`/patients/${patientId}/discharge`], { maxAgeMs: 15 * 60_000, signal: stop.signal }),
      4000
    );
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [patientId]);
  return null;
}
