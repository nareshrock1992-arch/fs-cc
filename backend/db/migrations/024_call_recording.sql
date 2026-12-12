-- 024_call_recording.sql — M5 call recording and playback.
-- 1. Per queue: recording on/off (default off) and an optional notice played before
--    the queue (typed text spoken by Piper, or a recorded file in <sounds_dir>/cc/).
--    With recording off the queue's export is unchanged (the manual record_template
--    from 023 keeps working exactly as before).
-- 2. call_recordings: one row per recorded queue call, made by the backend when the
--    file <FS_RECORDING_DIR>/cc/<uuid>.wav is found after hang-up. The path is
--    relative to FS_RECORDING_DIR and only ever read from here (never from a request).
-- 3. system_settings: small key/value settings (recording_keep_days, 0 = keep forever;
--    recording_notice_on_move, default true = callers moved in from another queue hear the notice too).
-- 4. supervisor_queues: which queues' recordings a supervisor may play.
--
-- Migration-runner contract: no BEGIN/COMMIT (one transaction per file), idempotent.

ALTER TABLE queues ADD COLUMN IF NOT EXISTS recording_enabled     BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE queues ADD COLUMN IF NOT EXISTS recording_notice_text VARCHAR(300);
ALTER TABLE queues ADD COLUMN IF NOT EXISTS recording_notice_file VARCHAR(64);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'queues_recording_notice_file_chk') THEN
    ALTER TABLE queues ADD CONSTRAINT queues_recording_notice_file_chk
      CHECK (recording_notice_file IS NULL OR recording_notice_file ~ '^[A-Za-z0-9_-]+\.wav$');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS call_recordings (
  id            BIGSERIAL PRIMARY KEY,
  call_uuid     VARCHAR(64)  NOT NULL UNIQUE REFERENCES calls(call_uuid) ON DELETE CASCADE,
  queue_name    VARCHAR(64),
  rel_path      VARCHAR(255) NOT NULL,          -- e.g. cc/<uuid>.wav, relative to FS_RECORDING_DIR
  size_bytes    BIGINT       NOT NULL,
  duration_s    INT          NOT NULL DEFAULT 0,
  sha256        CHAR(64),
  legal_hold    BOOLEAN      NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ,
  delete_reason VARCHAR(64),
  CONSTRAINT call_recordings_rel_path_chk CHECK (rel_path ~ '^cc/[A-Za-z0-9-]+\.wav$')
);
CREATE INDEX IF NOT EXISTS idx_call_recordings_created_live
  ON call_recordings (created_at) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS system_settings (
  key        VARCHAR(64)  PRIMARY KEY,
  value      JSONB        NOT NULL,
  updated_by VARCHAR(128),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);
INSERT INTO system_settings (key, value, updated_by) VALUES ('recording_keep_days', '90'::jsonb, 'migration-024')
  ON CONFLICT (key) DO NOTHING;
INSERT INTO system_settings (key, value, updated_by) VALUES ('recording_notice_on_move', 'true'::jsonb, 'migration-024')
  ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS supervisor_queues (
  user_id  INT NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
  queue_id INT NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, queue_id)
);
CREATE INDEX IF NOT EXISTS idx_supervisor_queues_queue ON supervisor_queues (queue_id);
