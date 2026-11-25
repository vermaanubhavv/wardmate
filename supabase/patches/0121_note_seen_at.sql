-- When the day's progress note was actually seen, as the resident set it before printing.
--
-- Rounds are often seen at one time and typed later. The printed sheet used to show the moment
-- it was printed; now it shows this when set. Stored on the day's own manual "Today's note"
-- entry (app/patients/[id]/note/actions.ts), beside recorded_at — which stays the real time the
-- entry was made, so the record keeps both: when it was typed, and when the doctor says it was seen.
--
-- Null means "not set": the sheet prints the current time, exactly as before.
--
-- Additive; safe to run more than once.

begin;

alter table entries add column if not exists note_seen_at timestamptz;

commit;
