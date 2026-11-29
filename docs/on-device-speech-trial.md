# On-device speech — trial

A trial, not a feature. It answers one question: **is the phone's own speech recognition, with
no internet, good enough at a ward round to be worth building on?**

## What it does

After a bedside recording (the mic on a patient's screen), the app also asks the phone to write
down what it heard, on the phone itself. The result appears under the recorder as
"Trial · heard by this phone, not saved", and beside the recording in the connection bar while
it waits to be sent.

With signal, the server's transcript appears just above it, so the two can be read against each
other at the bedside.

## What it does not do

- It is not stored on the patient's record, and not sent to the server.
- No values are taken from it. The server still transcribes the original audio and extracts
  from that, exactly as before; the phone's text changes nothing.
- It never uses Apple's or Google's servers. Both halves ask only for the recogniser that runs
  on the phone, and a phone that cannot do Indian English (`en-IN`) offline answers "cannot" —
  a recording names a patient.

## Where

Both apps need a rebuild; this is the first change that does not arrive with a deploy.

- **iPhone.** `ios/App/App/SceneDelegate.swift` (the "transcribe" handler) and
  `NSSpeechRecognitionUsageDescription` in `Info.plist`.
- **Android, 13 or later.** `android/app/.../OnDeviceSpeechPlugin.java`, registered in
  `MainActivity`, and the `<queries>` entry in `AndroidManifest.xml`. Android only recognises
  from raw sound, so the plugin first unpacks the recording to 16 kHz mono in the app's cache
  and deletes it once the phone has listened. Indian English has to be downloaded to the phone
  once, with internet; if it is missing the plugin asks Android to fetch it and says so.
- **Web.** `lib/native/on-device-speech.ts`, called from `app/patients/[id]/recorder.tsx` after
  a recording is saved. In a browser, or an app built before this, nothing shows.

## Running it

Both apps open the live site, so to try a branch the app has to be pointed at it: set
`server.url` in `capacitor.config.ts` to a computer on the same Wi-Fi running this branch
(`docs/ios-app.md`, `docs/android-app.md`), and set it back afterwards.

- **iPhone:** on a Mac, `npx cap sync ios`, `npx cap open ios`, run on an iPhone.
- **Android:** `npx cap sync android`, `npx cap open android`, run on a phone with Android 13+.

Then open a patient, record a bedside note, and read the phone's line against the server's.
Aeroplane mode, and record again.

## What to look for

- Does it run at all: does this phone do `en-IN` on the device? The panel says if not. On
  Android the first try may only start the language download.
- Does it accept the recording? The web view records fragmented MP4; if iOS cannot read it the
  panel shows the system's own error, and the fix is to record that audio natively.
- Drug names, doses and numbers: right, wrong, or missing?
- A long recording with pauses: is the whole of it there, or only the last stretch?
- How long it takes after "stop".

## Not verified

- **iPhone:** the Swift was written without a Mac. It has not been compiled or run.
- **Android:** the plugin compiles against the Android 14 framework, and its sound conversion
  was run on test tones (48 kHz stereo, 44.1 kHz, 8 kHz). It has not been built into the app or
  run on a phone, so decoding a real recording and the recogniser itself are untried.
- **Web:** tested against stand-ins for both apps (`lib/__tests__/on-device-speech.test.ts`).
