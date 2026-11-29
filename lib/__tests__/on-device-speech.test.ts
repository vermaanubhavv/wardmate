import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hearOnDevice, onDeviceSpeechAvailable } from "../native/on-device-speech";

/** The web half of the on-device speech trial, against a stand-in for the iPhone app. */

type Posted = { id: string; audio: string; ext: string };
let listeners: ((e: Event) => void)[];
let posted: Posted[];

const reply = (detail: object) => listeners.forEach((l) => l({ detail } as unknown as Event));

beforeEach(() => {
  listeners = [];
  posted = [];
  vi.stubGlobal("window", {
    addEventListener: (_: string, l: (e: Event) => void) => listeners.push(l),
    removeEventListener: (_: string, l: (e: Event) => void) => (listeners = listeners.filter((x) => x !== l)),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const installApp = () =>
  vi.stubGlobal("webkit", { messageHandlers: { transcribe: { postMessage: (m: Posted) => posted.push(m) } } });

const recording = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mp4" });

describe("on-device speech (trial)", () => {
  it("is unavailable in a browser and in an app built before the trial", async () => {
    expect(onDeviceSpeechAvailable()).toBe(false);
    expect(await hearOnDevice(recording, "m4a")).toEqual({ error: "This phone's app cannot do this yet." });
  });

  it("hands the recording to the app and returns what it heard", async () => {
    installApp();
    expect(onDeviceSpeechAvailable()).toBe(true);
    const heard = hearOnDevice(recording, "m4a");
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ audio: "AQID", ext: "m4a" });
    reply({ id: "someone-else", text: "not this one" });
    reply({ id: posted[0].id, text: " drain output 40 ml " });
    expect(await heard).toEqual({ text: "drain output 40 ml" });
    expect(listeners).toHaveLength(0);
  });

  it("passes on the phone's reason when it cannot", async () => {
    installApp();
    const heard = hearOnDevice(recording, "m4a");
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    reply({ id: posted[0].id, error: "This iPhone cannot recognise Indian English without the internet." });
    expect(await heard).toEqual({ error: "This iPhone cannot recognise Indian English without the internet." });
  });

  it("gives up after two minutes rather than wait for ever", async () => {
    installApp();
    vi.useFakeTimers();
    const heard = hearOnDevice(recording, "m4a");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await heard).toEqual({ error: "The phone took too long to write this down." });
  });
});
