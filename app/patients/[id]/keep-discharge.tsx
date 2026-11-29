"use client";

import { useEffect } from "react";

const EVERY_MS = 15 * 60_000;

/**
 * Keeps a copy of this patient's discharge summary on the phone, so it opens with no signal
 * even if it was never opened here (docs/offline-discharge.md).
 *
 * The summary is compiled on the server from the record, and the record cannot grow without
 * signal — turning speech into values needs the server — so the last compiled copy plus this
 * phone's own edits (lib/discharge-local.ts) is everything an on-phone compile could produce.
 * The X-WM-Keep header is what makes public/sw.js save the page; nothing is drawn.
 *
 * ponytail: only patients opened on this phone, at most every 15 minutes each, and only the
 * summary the main button opens — warm the whole ward from the ward list, and other doctors'
 * summaries, if residents meet "not opened on this phone yet" in practice.
 */
export default function KeepDischarge({ patientId }: { patientId: string }) {
  useEffect(() => {
    const key = `wm-kept-discharge:${patientId}`;
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
    if (!navigator.onLine || saveData) return;
    try {
      if (Date.now() - Number(sessionStorage.getItem(key) ?? 0) < EVERY_MS) return;
    } catch {
      // No session storage: fetch it this once.
    }
    // After the patient's own screen has had the connection to itself.
    const timer = setTimeout(() => {
      fetch(`/patients/${patientId}/discharge`, { headers: { accept: "text/html", "X-WM-Keep": "1" } })
        .then((r) => {
          if (r.ok) sessionStorage.setItem(key, String(Date.now()));
        })
        .catch(() => {});
    }, 4000);
    return () => clearTimeout(timer);
  }, [patientId]);
  return null;
}
