/**
 * Keeping screens on the phone before they are needed.
 *
 * public/sw.js saves a screen when it is opened, which only helps for patients somebody
 * happened to open on this phone. On a ward with no signal that is the wrong half. So while
 * there IS signal, the app fetches the screens it will need and the worker saves them — the
 * X-WM-Keep header is what marks a fetch as this, so it is saved without being shown and
 * without being counted as somebody looking at the patient (app/patients/[id]/page.tsx).
 *
 * One at a time, on purpose: this shares one or two bars with the resident's own taps.
 */
export const KEEP_HEADER = "X-WM-Keep";

/** When the phone's copy of a screen was fetched, or null if it has none. */
export async function savedAt(url: string): Promise<number | null> {
  try {
    const hit = await caches.match(url);
    const at = Date.parse(hit?.headers.get("date") ?? "");
    return hit && Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

export type KeepResult = {
  /** Screens whose copy on the phone is now no older than `maxAgeMs`. */
  kept: number;
  total: number;
  /** The oldest copy among those, so the screen can say "saved as of". Null if none are kept. */
  oldest: number | null;
};

/**
 * Bring the phone's copy of each screen up to date, skipping any fetched within `maxAgeMs`.
 * Stops at the first fetch that fails outright — the signal has gone, and the rest would only
 * queue behind it — and whenever `signal` aborts (the resident moved on).
 */
export async function keepScreens(
  urls: string[],
  { maxAgeMs, signal, onProgress }: { maxAgeMs: number; signal?: AbortSignal; onProgress?: (r: KeepResult) => void }
): Promise<KeepResult> {
  const result: KeepResult = { kept: 0, total: urls.length, oldest: null };
  const count = (at: number) => {
    result.kept += 1;
    result.oldest = result.oldest === null ? at : Math.min(result.oldest, at);
    onProgress?.({ ...result });
  };

  for (const url of urls) {
    if (signal?.aborted) break;
    const had = await savedAt(url);
    if (had !== null && Date.now() - had < maxAgeMs) {
      count(had);
      continue;
    }
    try {
      const res = await fetch(url, { headers: { accept: "text/html", [KEEP_HEADER]: "1" }, signal });
      // Signed out, or a patient who has left the ward: nothing to keep, carry on.
      if (res.ok && !res.redirected) count(Date.now());
    } catch {
      break;
    }
  }
  return result;
}
