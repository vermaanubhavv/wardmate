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
 * Only the iPhone app has the native half (the "transcribe" handler in
 * ios/App/App/SceneDelegate.swift), and only a build made after it was added. Everywhere else
 * `onDeviceSpeechAvailable()` is false and nothing happens.
 */

type Handler = { postMessage(message: unknown): void };
export type Heard = { text: string } | { error: string };

const handler = (): Handler | undefined =>
  (globalThis as unknown as { webkit?: { messageHandlers?: { transcribe?: Handler } } }).webkit?.messageHandlers
    ?.transcribe;

export function onDeviceSpeechAvailable(): boolean {
  return Boolean(handler());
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
