/**
 * TRIAL: the phone's own speech recognition, with no internet (docs/on-device-speech-trial.md).
 *
 * A recording made with no signal says nothing until the server has heard it. This asks the
 * phone to write down what it heard straight away, so the trial can answer one question: is
 * the phone's hearing of a ward round good enough to be worth building on?
 *
 * What comes back is shown beside the recording and nowhere else. It is never stored on the
 * record, never sent to the server and never turned into values: the server still transcribes
 * the original audio, and that stays the only source of anything clinical.
 *
 * The native half is the "transcribe" handler in ios/App/App/SceneDelegate.swift on iPhone and
 * OnDeviceSpeechPlugin.java on Android (Android 13 or later) — in app builds made after each was
 * added. Everywhere else `onDeviceSpeechAvailable()` is false and nothing happens.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";

type Handler = { postMessage(message: unknown): void };
export type Heard = { text: string } | { error: string };

const handler = (): Handler | undefined =>
  (globalThis as unknown as { webkit?: { messageHandlers?: { transcribe?: Handler } } }).webkit?.messageHandlers
    ?.transcribe;

const AndroidSpeech = registerPlugin<{
  transcribe(job: { audio: string; ext: string }): Promise<{ text?: string; error?: string }>;
}>("OnDeviceSpeech");

/** True only in an Android app build that carries the plugin; an older build has no such name. */
const onAndroid = () => Capacitor.getPlatform() === "android" && Capacitor.isPluginAvailable("OnDeviceSpeech");

export function onDeviceSpeechAvailable(): boolean {
  return Boolean(handler()) || onAndroid();
}

/** The native side has two minutes; a recording is three at most, and recognition runs faster
 *  than speech. Past that the trial says so rather than leave a spinner. */
const PATIENCE_MS = 120_000;

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  // In pieces: one String.fromCharCode over megabytes overflows the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** What the phone heard in this recording. Resolves, never rejects. */
export async function hearOnDevice(audio: Blob, ext: string): Promise<Heard> {
  if (onAndroid()) {
    // Capacitor answers the call itself, so there is no event to wait for. The plugin gives up
    // by itself just inside PATIENCE_MS.
    try {
      const heard = await AndroidSpeech.transcribe({ audio: await base64(audio), ext });
      return heard.error ? { error: heard.error } : { text: (heard.text ?? "").trim() };
    } catch {
      return { error: "The app could not listen to the recording." };
    }
  }

  const native = handler();
  if (!native) return { error: "This phone's app cannot do this yet." };
  const id = crypto.randomUUID();

  return new Promise<Heard>((resolve) => {
    const finish = (heard: Heard) => {
      clearTimeout(timer);
      window.removeEventListener("wm-heard", onHeard);
      resolve(heard);
    };
    const onHeard = (e: Event) => {
      const d = (e as CustomEvent<{ id?: string; text?: string; error?: string }>).detail;
      if (d?.id !== id) return;
      finish(d.error ? { error: d.error } : { text: (d.text ?? "").trim() });
    };
    const timer = setTimeout(() => finish({ error: "The phone took too long to write this down." }), PATIENCE_MS);
    window.addEventListener("wm-heard", onHeard);
    base64(audio).then(
      (data) => native.postMessage({ id, audio: data, ext }),
      () => finish({ error: "The recording could not be handed to the phone." })
    );
  });
}
