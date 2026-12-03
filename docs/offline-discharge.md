# Offline discharge

Branch `claude/offline-discharge`. Built here in steps and merged only when the whole thing
works; `main` keeps the current discharge until then.

## Why

Hospitals have little or no signal. A discharge summary must open, be worked on and be finished
on the phone with no connection and no model. The AI drafts become an extra a unit can pay for,
never something the summary depends on.

## Decisions (the user's, 2026-11-29)

- **Everything works with no signal.** The default draft of every section is built by fixed
  rules. AI is optional and paid.
- **The summary opens and is worked on with no signal.** First planned as compiling on the
  phone; built as keeping the last compiled copy plus the phone's own edits (step 4 says why).
- **Several summaries per patient, all kept.** Two doctors who each start one offline both keep
  theirs; nothing is merged and nothing is overwritten. Which one is printed and sent with the
  patient is decided later, by people.
- **A summary list on the patient's Discharge tab.** One row per summary started, continued or
  saved on someone's phone:

  ```
  Discharge Summary — Dr. Anubhav
  Started on 29 Nov at 10:40
  Status — Pending investigations / Clinical course incomplete / …
  ```

  Tapping a row opens that summary. The status line is the first things the completeness checks
  (`lib/discharge-checks.ts`) still block on.
- **Later, and optional:** syncing offline edits between phones, and finalising with AI.
- **Report photos wait for signal.** A photo cannot be read without the model; it queues and
  values can be typed meanwhile.

## Steps

1. **Rule-built drafts — done.** `lib/discharge-rules.ts` drafts the three sections the model
   used to write (Indication, Clinical Course, Relevant Investigations).
   Tests: `lib/__tests__/discharge-rules.test.ts`.
2. **The rule draft is the default — done.** `compileDischargeDraft` fills the three sections;
   opening the workspace calls no model. "Rewrite with AI" is a button on each card (not yet
   gated on a paid plan). Still automatic and still AI: the proofread when the print sheet
   opens (`proofreadDischarge`); with no signal it changes nothing.
3. **Several summaries per patient — done, not yet run against a database.** Patch `0121`
   replaces one-row-per-patient with one row per (patient, author). `pickSummary`
   (`lib/discharge-data.ts`) decides which row a screen or a save means: a named row (`?s=<id>`),
   the doctor's own (`?s=mine`), or by default their own if they have one, else the latest.
   The Discharge tab lists every summary (`/api/patients/[id]/discharge/summaries`,
   `listDischargeSummaries`). A doctor can discard only their own.
4. **The summary opens with no signal — done, not yet tried on a phone.** Not by compiling on
   the phone, which turned out to be unnecessary: the record cannot grow without signal
   (turning speech into values needs the server), so the last server-compiled page plus this
   phone's own edits is everything an on-phone compile could produce. `KeepDischarge`
   (`app/patients/[id]/keep-discharge.tsx`) fetches the summary page whenever a patient is
   opened with signal, which makes `public/sw.js` keep it.
5. **Save on the phone, send later — done, not yet tried on a phone.** Section saves, approvals
   and the "nothing to list" mark go through `runOrQueue` like the note cards
   (`lib/offline-actions.ts`); a section typed repeatedly offline is one row in the outbox
   (`key`), sent in order. `lib/discharge-local.ts` remembers every save and lays it back over
   a page redrawn from the phone's copy. Finalise, Reopen and Discard need signal and say so.
6. **Report photos queue — done.** A photo taken with no signal on "Add investigation reports"
   joins the outbox and is read later into To check, like one taken from the Tests tab.

## The whole ward on the phone

Built after the six steps, on the same branch, because an offline summary is no use for a
patient whose screen the phone never fetched.

- `KeepWard` (`app/ward/keep-ward.tsx`) runs while the ward list is open with signal. One screen
  at a time, it fetches every patient's screen and discharge summary, and the unit's to-do,
  to-check and handover, and says how far it has got ("The whole ward is saved on this phone,
  as of 10:42").
- `lib/keep-screens.ts` does the fetching: a copy under 30 minutes old is skipped, the first
  failed fetch stops the run, and leaving the ward list stops it.
- Each fetch carries `X-WM-Keep`. `public/sw.js` saves it without showing it; the patient page
  does not write a `patient_access_log` row for it, because nobody looked.
- The native apps get this with no rebuild: both are the live site in a web view
  (`capacitor.config.ts`), and the same service worker runs in them.

## What a phone keeps, and for how long

- **Saved screens are erased after 48 hours without reaching WardMate** (`OFFLINE_LIMIT_MS` in
  `public/sw.js`). The worker notes each time the server answers; a phone that has gone 48 hours
  without one erases its saved screens the next time one is asked for, before showing anything,
  and says why. The page then erases the discharge sections it keeps itself
  (`app/register-sw.tsx`, `lib/discharge-local.ts`).
- **Recordings, notes and edits still waiting to be sent are never erased by this.** They exist
  nowhere else.
- Sign-out erases all of it, as before.
- **App lock, in both native apps.** Face ID, fingerprint or the phone's own passcode before
  the app shows anything, when it is opened and after five minutes out of sight
  (`AppLock` in `ios/App/App/SceneDelegate.swift`, `android/app/.../AppLock.java`). Native and
  offline: nothing on the website is involved. It needs an app rebuild, and does not exist in a
  browser or the home-screen web app, where the 48-hour erase is the only limit.
- **Sealed with the app lock's key (native apps).** Everything waiting to be sent — recordings,
  the live second-by-second chunks, typed notes, photos, queued taps and discharge edits — and
  the discharge sections saved on the phone are encrypted with AES-256-GCM (`lib/sealed.ts`,
  `lib/outbox.ts`, `lib/discharge-local.ts`). The key is 32 random bytes kept in the iPhone's
  Keychain (`StoreKey` in `SceneDelegate.swift`) or wrapped by the Android Keystore
  (`StoreKeyPlugin.java`), bound to that one phone, and handed to the page only after the app
  lock is passed (`lib/native/store-key.ts`).
- **Two rules outrank the encryption**, because what waits in the outbox exists nowhere else:
  with no key to hand a row is stored plain rather than not stored, and a row that cannot be
  opened is listed as sealed and left exactly as it is — never sent, changed or written over.
  The key is made once and never replaced; if it cannot be read the answer is "no key".
- **The saved screens are sealed too** (`public/sw.js`, "Sealed screens"). The page hands the
  service worker the key once the lock is passed (`app/register-sw.tsx`); the worker keeps it
  in memory only. When the worker has been stopped and started again it asks an open page for
  the key, which nobody notices. When the app is opened cold with no signal there is no page to
  ask, so the worker answers with a small unsealed page — nothing of a patient in it — that asks
  the app for the key, hands it over and loads the screen again.
- A phone that has ever been given a key is a sealing phone for good (`/__wm-sealing`): with no
  key to hand it saves no screen rather than save one in the clear. The first key a phone gets
  erases whatever screens it had saved unsealed. A saved screen that will not open with the
  phone's key is thrown away; a screen can always be fetched again.
- Both apps answer the key request the same way, a `wm-store-key` event, and only to pages on
  the app's own address — the web view also shows the sign-in service's pages.
- Rows stored before sealing existed are read as they are and leave with the next send; they
  are not re-sealed in place.
- A browser, the home-screen web app and an app built before this have no key: nothing changes
  there.

## Data use

- Live dictation streams at 16 kHz instead of the microphone's 48 (`lib/stt/downsample.ts`):
  about 1.9 MB a minute instead of 5.8. Compressed streaming is not possible on iPhone, which
  is why it is raw sound at all.
- Every recorder asks for 32 kbps (pull request #257, on `main`'s side, not this branch).
- Not done: shrinking photos before upload (needs a reading-accuracy check on real register
  pages), and having the ward sync fetch only what changed.

## Before this merges

Nothing below has been done; a cloud session has no database and no phone.

- Run patch `0121` against a copy of the database and open a patient who already has a summary.
- On a phone, with signal: open a patient, wait a few seconds, switch to aeroplane mode, open
  Discharge, type in two sections, approve the Clinical Course, close and reopen the app. The
  edits and the approval should still be there, and the bar should show them waiting.
- Back online: the queue sends; the server copy matches the phone.
- Two accounts on one patient: each starts a summary; both appear on the Discharge tab; neither
  can discard the other's.
- A clinician reads the three rule-built sections for a few real stays and signs off the
  choices in `lib/discharge-rules.ts` (see below).
- On a phone with signal, open the ward list and wait for "The whole ward is saved on this
  phone". Aeroplane mode, then open a patient never opened before, and their discharge.
- Check the unit owner's access log shows no rows from that background saving, and still shows
  one when a patient is actually opened.
- Do a live dictation with drug names and numbers and compare it with one from the live site:
  the 16 kHz stream should transcribe the same.
- In a rebuilt app, with the whole ward saved: aeroplane mode, close the app completely, open
  it, unlock — the ward list should appear after a brief "Opening your saved ward". Then leave
  the app idle for a minute and open another patient: no unlock step, no delay.
- In a rebuilt app: record with no signal, close the app, reopen and unlock — the recording must
  still be listed and must send. Then the same with the phone restarted in between.
- Watch data use on a weak connection: the first save of a 30-bed ward is about 60 screens.

## Where the rules come from

Nothing in `lib/discharge-rules.ts` is a new clinical opinion. Each line is built from:

- **The record.** Every observation already has a kind (exam, note, drain, lab, …), a label, the
  words as said, and a time. The rules pick by kind and copy the words unchanged.
- **Fixed joining phrases** written in the file: "Admitted on", "Findings:", "POD 2 (30 Aug):",
  "High on". These are the only words the rules add.
- **Ranges that already exist** in `lib/lab-ranges.ts`: the range printed on the report first,
  then the unit's own, then a typical adult range. The range used is always printed.
- **The unit's discharge templates**, as before, for medication, advice and follow-up.

The rules themselves (which kinds go in the course, what prints by default) are choices in that
file and need a clinician's sign-off before merge, the way the scoring pathways were signed off.

## Not decided

- Which of several summaries is the one printed and sent.
- How the paid AI plan is checked.
- Whether a finalised summary can be reopened from a different phone.
- Whether a screen read later from the phone's copy should be written to the access log when
  the signal returns. Today it is not, for any saved screen.

Decided 2026-11-29: the proofread on Print and the "Rewrite with AI" buttons stay on for
everyone. Paying for AI comes later.
