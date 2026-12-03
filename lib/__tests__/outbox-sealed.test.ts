import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The outbox sealed with the app lock's key. What matters more than the encryption is what
 * happens when the key is not there: the words waiting on the phone exist nowhere else, so
 * nothing may be dropped, sent half-open or written over. Synthetic words only.
 */

const lock = vi.hoisted(() => ({ key: null as CryptoKey | null }));
vi.mock("@/lib/native/store-key", () => ({ storeKey: async () => lock.key }));

import {
  flush,
  listWaiting,
  noteHeard,
  putChunk,
  queueItem,
  recoverInterruptedChunks,
  saveRecording,
} from "../outbox";
import { localSections, rememberSection } from "../discharge-local";

const newKey = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const SECRET = "bed 12 drain forty millilitres";
const audio = () => new Blob([new TextEncoder().encode(SECRET.repeat(60))], { type: "audio/mp4" });
const note = { kind: "text" as const, url: "/api/entries/text", patientId: "p1", label: "Spoken words", text: SECRET };
const bedside = { kind: "bedside" as const, url: "/api/entries/voice", patientId: "p1", label: "Bedside note", mimeType: "audio/mp4" };

/** Everything in a store exactly as it sits on the phone. */
const raw = (store: string) =>
  new Promise<unknown[]>((resolve, reject) => {
    const open = indexedDB.open("coreresident-outbox");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const all = open.result.transaction(store).objectStore(store).getAll();
      all.onsuccess = () => {
        open.result.close();
        resolve(all.result);
      };
    };
  });

/** Every readable byte of a stored row, as text — to search for words that should not be there. */
const readable = async (value: unknown): Promise<string> => {
  if (value instanceof Blob) return new TextDecoder().decode(await value.arrayBuffer());
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(value);
  if (ArrayBuffer.isView(value)) return new TextDecoder().decode(value as Uint8Array);
  if (value && typeof value === "object")
    return (await Promise.all(Object.entries(value).map(async ([k, v]) => `${k} ${await readable(v)}`))).join(" ");
  return String(value);
};

const fetchMock = vi.fn();
let stored: Record<string, string>;

beforeEach(async () => {
  indexedDB = new IDBFactory();
  lock.key = await newKey();
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
  stored = {};
  vi.stubGlobal("window", { dispatchEvent: () => true });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "localStorage",
    new Proxy(stored, {
      get: (t, k: string) =>
        k === "getItem" ? (n: string) => t[n] ?? null : k === "setItem" ? (n: string, v: string) => void (t[n] = v) : t[k],
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("with the app unlocked", () => {
  it("stores nothing that can be read off the phone", async () => {
    await saveRecording("r1", { ...bedside, audio: audio() });
    await queueItem(note);
    const onPhone = await readable(await raw("pending"));
    expect(onPhone).not.toContain("drain");
    expect(onPhone).not.toContain("Bedside note");
    expect(onPhone).not.toContain("Spoken words");
  });

  it("reads back exactly what was stored", async () => {
    await saveRecording("r1", { ...bedside, audio: audio() });
    const [item] = await listWaiting();
    expect(item).toMatchObject({ id: "r1", label: "Bedside note", patientId: "p1", attempts: 0 });
    expect(item.audio?.type).toBe("audio/mp4");
    expect(await item.audio?.text()).toBe(SECRET.repeat(60));
  });

  it("sends a sealed recording whole, once, and then lets go of it", async () => {
    await saveRecording("r1", { ...bedside, audio: audio() });
    expect((await flush()).sent).toBe(1);
    const form = fetchMock.mock.calls[0][1].body as FormData;
    expect(await (form.get("audio") as Blob).text()).toBe(SECRET.repeat(60));
    expect(await raw("pending")).toEqual([]);
  });

  it("still replaces an older queued copy under the same key", async () => {
    const section = (text: string) => ({ kind: "action" as const, url: "", action: "dischargeSection", label: "Discharge summary", args: ["p1", "clinicalCourse", { text }], key: "k" });
    await queueItem(section("first"));
    await queueItem(section("second"));
    const waiting = await listWaiting();
    expect(waiting.map((w) => (w.args?.[2] as { text: string }).text)).toEqual(["second"]);
  });

  it("reads a row stored plain before sealing existed", async () => {
    lock.key = null;
    await queueItem(note);
    lock.key = await newKey();
    expect((await listWaiting())[0].text).toBe(SECRET);
  });
});

describe("with no key to hand", () => {
  it("stores a recording plain rather than not at all", async () => {
    lock.key = null;
    await saveRecording("r1", { ...bedside, audio: audio() });
    expect(await (await listWaiting())[0].audio?.text()).toBe(SECRET.repeat(60));
    // And the check the sealed tests rely on does find words when they are there to find.
    expect(await readable(await raw("pending"))).toContain("drain");
  });

  it("lists a sealed row as sealed, and neither sends it nor loses it", async () => {
    await saveRecording("r1", { ...bedside, audio: audio() });
    const before = await raw("pending");
    const key = lock.key;

    lock.key = null;
    const [item] = await listWaiting();
    expect(item).toMatchObject({ id: "r1", locked: true });
    expect(item.audio).toBeUndefined();
    expect(await flush({ retryRefused: true })).toMatchObject({ sent: 0, failed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    // Nothing that handles the stand-in may write it over the real row.
    await noteHeard("r1", "anything");
    expect(await raw("pending")).toEqual(before);

    lock.key = key;
    expect(await (await listWaiting())[0].audio?.text()).toBe(SECRET.repeat(60));
    expect((await flush()).sent).toBe(1);
  });

  it("treats a different key the same way: sealed, kept, unsent", async () => {
    await saveRecording("r1", { ...bedside, audio: audio() });
    const before = await raw("pending");
    lock.key = await newKey();
    expect((await listWaiting())[0].locked).toBe(true);
    expect((await flush({ retryRefused: true })).sent).toBe(0);
    expect(await raw("pending")).toEqual(before);
  });
});

describe("a recording cut off mid-sentence", () => {
  const second = (n: number) => new Blob([new TextEncoder().encode(`${SECRET} ${n} `.repeat(30))], { type: "audio/mp4" });

  it("keeps each second sealed, and puts them back together on the next open", async () => {
    for (let i = 0; i < 3; i++) await putChunk("r9", i, second(i), bedside);
    expect(await readable(await raw("chunks"))).not.toContain("drain");

    const [recovered] = await recoverInterruptedChunks();
    expect(recovered.id).toBe("r9");
    expect(await recovered.audio?.text()).toBe([0, 1, 2].map((n) => `${SECRET} ${n} `.repeat(30)).join(""));
    expect(await raw("chunks")).toEqual([]);
    expect(await readable(await raw("pending"))).not.toContain("drain");
  });

  it("is left whole while the app is locked, and recovered once it is not", async () => {
    for (let i = 0; i < 3; i++) await putChunk("r9", i, second(i), bedside);
    const key = lock.key;

    lock.key = null;
    expect(await recoverInterruptedChunks()).toEqual([]);
    expect(await raw("chunks")).toHaveLength(3);
    expect(await raw("pending")).toEqual([]);

    lock.key = key;
    const [recovered] = await recoverInterruptedChunks();
    expect((await recovered.audio?.text())?.length).toBe([0, 1, 2].map((n) => `${SECRET} ${n} `.repeat(30)).join("").length);
  });
});

describe("discharge sections saved on the phone", () => {
  it("are sealed in storage and read back", async () => {
    await rememberSection("p1", "mine", "clinicalCourse", { text: SECRET }, 5);
    await rememberSection("p1", "mine", "indication", { text: "why" }, 6);
    await rememberSection("p2", "mine", "clinicalCourse", { text: "another patient" }, 7);
    expect(JSON.stringify(stored)).not.toContain("drain");
    expect(await localSections("p1", "mine")).toEqual({
      clinicalCourse: { at: 5, value: { text: SECRET } },
      indication: { at: 6, value: { text: "why" } },
    });
  });

  it("are not shown while the app is locked", async () => {
    await rememberSection("p1", "mine", "clinicalCourse", { text: SECRET });
    lock.key = null;
    expect(await localSections("p1", "mine")).toEqual({});
  });
});
