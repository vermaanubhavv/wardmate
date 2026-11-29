-- More than one discharge summary per patient: one per doctor who starts one.
--
-- WHY. Hospitals have little signal, so a summary is started and worked on a phone that may not
-- reach the server for hours (docs/offline-discharge.md). Two doctors who each start one for the
-- same patient must both keep theirs: nothing is merged and nothing is overwritten, and which
-- one is printed is decided by people, later. Patch 0050 allowed one row per patient, so the
-- second doctor's first save would have silently become an edit to the first doctor's summary.
--
-- Now: one row per (patient, author). Every existing row is kept exactly as it is — it stays
-- the summary of whoever created it. Rows with no recorded author (created_by null) are never
-- treated as each other's duplicate by the index, so none of them can fail it.
--
-- Safe to run more than once.

begin;

alter table discharge_summaries drop constraint if exists discharge_summaries_patient_id_key;

create unique index if not exists discharge_summaries_patient_author_idx
  on discharge_summaries (patient_id, created_by);

commit;
