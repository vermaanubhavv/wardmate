import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hearOnDevice, onDeviceSpeechAvailable } from "../native/on-device-speech";

/** The web half of the on-device speech trial, against stand-ins for the two apps. */

const android = vi.hoisted(() => ({ platform: "web", hasPlugin: false, transcribe: vi.fn() }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => android.platform, isPluginAvailable: () => android.hasPlugin },
  registerPlugin: () => ({ transcribe: android.transcribe }),
}));

type Posted = { id: string; audio: string; ext: string };
let listeners: ((e: Event) => void)[];
let posted: Posted[];

const reply = (detail: object) => listeners.forEach((l) => l({ detail } as unknown as Event));

beforeEach(() => {
  android.platform = "web";
  android.hasPlugin = false;
  android.transcribe.mockReset();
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

  it("asks the Android app's plugin and returns what it heard, or its reason", async () => {
    android.platform = "android";
    android.hasPlugin = true;
    expect(onDeviceSpeechAvailable()).toBe(true);

    android.transcribe.mockResolvedValueOnce({ text: " wound healthy " });
    expect(await hearOnDevice(recording, "webm")).toEqual({ text: "wound healthy" });
    expect(android.transcribe).toHaveBeenCalledWith({ audio: "AQID", ext: "webm" });

    android.transcribe.mockResolvedValueOnce({ error: "This needs Android 13 or later; this phone is on an older version." });
    expect(await hearOnDevice(recording, "webm")).toEqual({
      error: "This needs Android 13 or later; this phone is on an older version.",
    });

    android.transcribe.mockRejectedValueOnce(new Error("bridge"));
    expect(await hearOnDevice(recording, "webm")).toEqual({ error: "The app could not listen to the recording." });
  });

  it("is unavailable in an Android app built before the plugin", () => {
    android.platform = "android";
    expect(onDeviceSpeechAvailable()).toBe(false);
  });

  it("gives up after two minutes rather than wait for ever", async () => {
    installApp();
    vi.useFakeTimers();
    const heard = hearOnDevice(recording, "m4a");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await heard).toEqual({ error: "The phone took too long to write this down." });
  });
});
