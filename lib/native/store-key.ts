/**
 * The key that seals what WardMate keeps on the phone, held by the app lock.
 *
 * Recordings waiting to be sent and the discharge sections saved on the phone are encrypted
 * with it (lib/sealed.ts). The key itself never rests beside them: the native app keeps it in
 * the iPhone's Keychain or behind the Android Keystore, bound to that one phone, and hands it
 * to the page only once the app lock has been passed (AppLock in
 * ios/App/App/SceneDelegate.swift, StoreKeyPlugin.java). Until then this waits.
 *
 * In a browser, the home-screen web app, or an app built before this existed, there is no
 * native side and the answer is null: things are stored as they always were.
 */

/** Both apps are asked the same way and answer the same way: a "wm-store-key" event carrying
 *  the id that was asked with. The unlock page in public/sw.js asks in exactly these words too,
 *  which is why this does not go through Capacitor — that page has no app code to call it with. */
type Native = { ask(id: string): void };
function native(): Native | null {
  const g = globalThis as unknown as {
    webkit?: { messageHandlers?: { storeKey?: { postMessage(message: unknown): void } } };
    WardMateStoreKey?: { request(id: string): void };
  };
  const ios = g.webkit?.messageHandlers?.storeKey;
  if (ios) return { ask: (id) => ios.postMessage({ id }) };
  const android = g.WardMateStoreKey;
  if (android) return { ask: (id) => android.request(id) };
  return null;
}

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

async function importKey(raw: string | undefined): Promise<CryptoKey | null> {
  // No crypto.subtle off HTTPS (a branch tested over a LAN address): stored plain, as before.
  if (!raw || !globalThis.crypto?.subtle) return null;
  try {
    return await crypto.subtle.importKey("raw", bytes(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
  } catch {
    return null;
  }
}

function askNative(): Promise<CryptoKey | null> {
  const app = native();
  if (!app) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const onKey = (e: Event) => {
      const d = (e as CustomEvent<{ id?: string; key?: string }>).detail;
      if (d?.id !== id) return;
      window.removeEventListener("wm-store-key", onKey);
      resolve(importKey(d.key));
    };
    window.addEventListener("wm-store-key", onKey);
    app.ask(id);
  });
}

let asked: Promise<CryptoKey | null> | null = null;

/**
 * The key, or null where there is none. Asked for once per page; the native side answers when
 * the app is unlocked, which may be a while.
 *
 * `waitMs` is how long this call will wait. A caller that cannot wait — a recording must be
 * kept NOW — gets null after it and stores unsealed: losing what was said at a bedside is the
 * one outcome worse than storing it plain. When the key does arrive, the queue is told, so
 * anything it could not open before is listed properly.
 */
export function storeKey(waitMs = 10_000): Promise<CryptoKey | null> {
  if (!asked) {
    asked = askNative().catch(() => null);
    if (typeof window !== "undefined")
      void asked.then((key) => key && window.dispatchEvent(new Event("outbox-changed")));
  }
  return Promise.race([asked, new Promise<null>((r) => setTimeout(() => r(null), waitMs))]);
}
