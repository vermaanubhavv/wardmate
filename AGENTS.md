<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Project notes

- Product rules that every feature follows: never invent a clinical value ("not recorded" is
  never a guess); every stored value keeps a verbatim source quote; a negative is stored only
  when explicitly said, and "not asked" is a distinct third state; numbers, drugs and doses
  stay amber until confirmed; only name, age, sex, bed and the optional UHID/IP and MRD numbers identify a patient, and tests,
  fixtures, logs and prompts carry synthetic data only; suggestions are phrased as questions
  or as a short "Consider …" ("Consider CBC with differential and CRP"), never as a diagnosis
  or an instruction.
- Migrations are additive, hand-numbered under `supabase/patches/` and applied by `npm run db:push`.
- History check (trees, validator, Ward/Academic toggle, examination checklist, evals):
  `docs/history-check.md`.
- What the standard surgical texts prescribe for a general-surgery history, and the gap against
  the shipped trees: `docs/surgical-history.md`.
- Ward shorthand on display (per-department table from the lexicon, which screens use it and
  which deliberately don't, the suggestion loop): `docs/ward-shorthand.md`.
- IV Fluid and Electrolyte Correction (the Learn shelf digest of Pandya's fluid-therapy text,
  which chapters the source edition actually carries, how to add a topic):
  `docs/iv-fluid-electrolyte-correction.md`.
- Offline discharge (rule-built drafts with no model, several summaries per patient, compile on
  the phone; built on its own branch): `docs/offline-discharge.md`.
- On-device speech (a trial in the iPhone and Android apps: what the phone hears with no internet, shown beside
  a bedside recording and never stored): `docs/on-device-speech-trial.md`.
