-- When a whole-round recording was seen, as set on the recording sheet's "Seen" chip.
--
-- A round dictation reaches each patient only after review, sometimes hours later. Its entries
-- are filed at this time (or, when null, at the moment it was recorded — created_at), not at
-- the moment the review was saved. Each entry keeps the real filing time in processed_at.
--
-- Additive; safe to run more than once.

begin;

alter table round_dictations add column if not exists recorded_at timestamptz;

commit;
