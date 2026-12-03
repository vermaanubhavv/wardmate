"use client";

import { useEffect } from "react";
import { clearLocalDischarge } from "@/lib/discharge-local";
import { storeKey } from "@/lib/native/store-key";

/** Tells the phone's browser about /sw.js, which is what makes "Add to Home Screen" work. */
export default function RegisterSW() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    // Under `next dev` chunk names are stable across edits, so the worker's cache-first
    // /_next/static/ rule would pin stale CSS/JS. Drop any worker a dev tab picked up.
    if (process.env.NODE_ENV !== "production") {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister())))
        .then(() => caches.keys())
        .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
        .catch(() => {});
      return;
    }

    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Not being installable is not worth breaking the page over.
    });

    // The worker erases this phone's saved screens once it has gone 48 hours without reaching
    // WardMate (OFFLINE_LIMIT_MS in public/sw.js), and leaves a mark saying when. The discharge
    // sections kept in this page's own storage go with them — the worker cannot reach those.
    const eraseIfWiped = () =>
      caches
        .match("/__wm-wiped")
        .then((mark) => mark?.text())
        .then((wipedAt) => {
          if (!wipedAt || localStorage.getItem("wm-wipe-seen") === wipedAt) return;
          clearLocalDischarge();
          localStorage.setItem("wm-wipe-seen", wipedAt);
        })
        .catch(() => {});
    void eraseIfWiped();
    const onVisible = () => document.visibilityState === "visible" && void eraseIfWiped();
    document.addEventListener("visibilitychange", onVisible);

    // In the native apps the worker seals the screens it saves, with the key the app lock holds
    // (public/sw.js). It keeps the key in memory only, so it is given one when the page loads
    // and again whenever it says it has lost it — a worker iOS stopped and started again.
    const giveKey = () =>
      storeKey(10 * 60_000)
        .then((key) => key && navigator.serviceWorker.ready.then((reg) => reg.active?.postMessage({ type: "store-key", key })))
        .catch(() => {});
    void giveKey();
    const onAsked = (e: MessageEvent) => e.data?.type === "need-key" && void giveKey();
    navigator.serviceWorker.addEventListener("message", onAsked);

    // Being on /login means there is no session, so any ward screens sitting in the offline
    // cache belong to somebody who has signed out. A shared phone must not keep them.
    if (window.location.pathname.startsWith("/login")) {
      navigator.serviceWorker.ready
        .then((reg) => reg.active?.postMessage("clear-pages"))
        .catch(() => {});
    }
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      navigator.serviceWorker.removeEventListener("message", onAsked);
    };
  }, []);
  return null;
}
