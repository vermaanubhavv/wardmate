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
- Decide whether the proofread on Print stays automatic (it is the one model call left that
  nobody asks for; it does nothing with no signal).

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
