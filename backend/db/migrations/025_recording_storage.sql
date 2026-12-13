-- 025_recording_storage.sql — CN-8 step 1: recording storage as a setting.
-- Every call_recordings row remembers WHERE its recording lives, so switching
-- RECORDING_STORAGE later (e.g. to shared S3 storage) does not break old recordings.
--   storage     provider name ('local' = <FS_RECORDING_DIR>/cc on the portal server's disk)
--   object_key  the key inside that storage; for local rows it equals rel_path
-- Additive only: existing rows become storage = 'local', object_key = rel_path.
-- The local provider still reads rel_path (guarded by call_recordings_rel_path_chk).
--
-- Migration-runner contract: no BEGIN/COMMIT (one transaction per file), idempotent.

ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS storage    VARCHAR(16)  NOT NULL DEFAULT 'local';
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS object_key VARCHAR(255);

UPDATE call_recordings SET object_key = rel_path WHERE object_key IS NULL;
