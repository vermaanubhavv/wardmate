import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Asking the native app for the key the app lock holds — against stand-ins for both apps. */

const RAW = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
let listeners: ((e: Event) => void)[];
let asked: { id: string }[];
let announced: string[];

/** A fresh copy of the module each time: it asks the app once per page and remembers. */
const load = async () => (await import("../native/store-key")).storeKey;

beforeEach(() => {
  vi.resetModules();
  listeners = [];
  asked = [];
  announced = [];
  vi.stubGlobal("window", {
    addEventListener: (_: string, l: (e: Event) => void) => listeners.push(l),
    removeEventListener: (_: string, l: (e: Event) => void) => (listeners = listeners.filter((x) => x !== l)),
    dispatchEvent: (e: Event) => announced.push(e.type),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const iphoneApp = () =>
  vi.stubGlobal("webkit", { messageHandlers: { storeKey: { postMessage: (m: { id: string }) => asked.push(m) } } });
const answer = (detail: object) => listeners.forEach((l) => l({ detail } as unknown as Event));

/** A key is the right one if it opens what the same bytes sealed. */
const works = async (key: CryptoKey | null) => {
  if (!key) return false;
  const iv = new Uint8Array(12);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new Uint8Array([7]));
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, sealed))[0] === 7;
};

describe("storeKey", () => {
  it("is null in a browser: nothing to ask", async () => {
    expect(await (await load())()).toBeNull();
  });

  it("asks the iPhone app once and gives every caller the key it answers with", async () => {
    iphoneApp();
    const storeKey = await load();
    const first = storeKey();
    const second = storeKey();
    expect(asked).toHaveLength(1);
    answer({ id: "not-this-one", key: RAW });
    answer({ id: asked[0].id, key: RAW });
    expect(await works(await first)).toBe(true);
    expect(await works(await second)).toBe(true);
    expect(await first).not.toHaveProperty("extractable", true);
  });

  it("is null when the app has no key to give", async () => {
    iphoneApp();
    const key = (await load())();
    answer({ id: asked[0].id });
    expect(await key).toBeNull();
  });

  it("stops waiting while the app is still locked, and tells the queue when the key arrives", async () => {
    iphoneApp();
    vi.useFakeTimers();
    const storeKey = await load();
    const impatient = storeKey(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await impatient).toBeNull();
    expect(announced).toEqual([]);

    answer({ id: asked[0].id, key: RAW }); // the lock is passed
    await vi.runAllTimersAsync();
    expect(await works(await storeKey(1000))).toBe(true);
    expect(announced).toEqual(["outbox-changed"]);
  });

  it("asks the Android app the same way", async () => {
    vi.stubGlobal("WardMateStoreKey", { request: (id: string) => asked.push({ id }) });
    const key = (await load())();
    expect(asked).toHaveLength(1);
    answer({ id: asked[0].id, key: RAW });
    expect(await works(await key)).toBe(true);
  });
});
