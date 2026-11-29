# On-device speech — trial

A trial, not a feature. It answers one question: **is the phone's own speech recognition, with
no internet, good enough at a ward round to be worth building on?**

## What it does

After a bedside recording (the mic on a patient's screen), the iPhone app also asks iOS to write
down what it heard, on the phone. The result appears under the recorder as
"Trial · heard by this phone, not saved", and beside the recording in the connection bar while
it waits to be sent.

With signal, the server's transcript appears just above it, so the two can be read against each
other at the bedside.

## What it does not do

- It is not stored on the patient's record, and not sent to the server.
- No values are taken from it. The server still transcribes the original audio and extracts
  from that, exactly as before; the phone's text changes nothing.
- It never uses Apple's servers. `requiresOnDeviceRecognition` is always set, and an iPhone that
  cannot do Indian English (`en-IN`) offline answers "cannot" — a recording names a patient.

## Where

- iPhone app only. `ios/App/App/SceneDelegate.swift` (the "transcribe" handler) and
  `NSSpeechRecognitionUsageDescription` in `Info.plist`. **This needs an app rebuild**; it is
  the first change that does not arrive with a deploy.
- Web: `lib/native/on-device-speech.ts`, called from `app/patients/[id]/recorder.tsx` after a
  recording is saved. With no handler (a browser, Android, an older app build) nothing shows.
- Android has no native half. Android can only recognise from a file on Android 13+, from raw
  PCM, with a language pack downloaded; that is a separate piece of work to do if the iPhone
  trial says the idea is worth it.

## Running it

1. On a Mac: check out `claude/offline-discharge`, point `server.url` in `capacitor.config.ts`
   at a deploy of this branch (or a Mac on the same Wi-Fi, see `docs/ios-app.md`),
   `npx cap sync ios`, `npx cap open ios`, run on an iPhone.
2. Open a patient, record a bedside note, allow speech recognition when asked.
3. Read the phone's line against the server's. Then aeroplane mode, and record again.

## What to look for

- Does it run at all: does this iPhone do `en-IN` on the device? The panel says if not.
- Does it accept the recording? The web view records fragmented MP4; if iOS cannot read it the
  panel shows the system's own error, and the fix is to record that audio natively.
- Drug names, doses and numbers: right, wrong, or missing?
- A long recording with pauses: is the whole of it there, or only the last stretch?
- How long it takes after "stop".

## Not verified

The Swift was written without a Mac: it has not been compiled or run. The web half is tested
against a stand-in for the app (`lib/__tests__/on-device-speech.test.ts`).
