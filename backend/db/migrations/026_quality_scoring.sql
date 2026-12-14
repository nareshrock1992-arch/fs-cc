-- 026_quality_scoring.sql — QM1 quality scoring of recorded calls (owner approved 2026-12-13).
-- Adds (all additive; no existing table, column or row is changed):
--   1. qm_forms            — evaluation forms (name, default flag, retired)
--   2. qm_form_versions    — one row per version; the definition (sections, questions, weights) is JSON.
--                            published_at NULL = the form's one editable draft; published rows are frozen
--                            (the backend never updates them; a trigger refuses it) and are never deleted once used.
--   3. qm_form_queues      — which form a queue uses (at most one per queue); queues without one use the default
--   4. qm_evaluations      — one scored call: call_uuid WITHOUT a foreign key (like call_wrapups in 015), so an
--                            evaluation outlives recording clean-up and call deletion; soft delete with reason
--   5. qm_answers          — one answer per question, with a copy of the question text as it was in that version
--   6. qm_disputes         — at most one dispute per evaluation (UNIQUE), answered once
-- The new user permission "evaluate_calls" lives in the existing users.permissions TEXT[] (004): no change here.
--
-- Migration-runner contract: no BEGIN/COMMIT (one transaction per file), idempotent, safe to re-run.

CREATE TABLE IF NOT EXISTS qm_forms (
  id           SERIAL PRIMARY KEY,
  name         VARCHAR(128) NOT NULL,
  description  TEXT,
  is_default   BOOLEAN      NOT NULL DEFAULT false,
  retired_at   TIMESTAMPTZ,
  created_by   VARCHAR(128),
  updated_by   VARCHAR(128),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
-- Only one default form (that is not retired).
CREATE UNIQUE INDEX IF NOT EXISTS uq_qm_forms_one_default ON qm_forms (is_default) WHERE is_default AND retired_at IS NULL;

DROP TRIGGER IF EXISTS trg_qm_forms_updated_at ON qm_forms;
CREATE TRIGGER trg_qm_forms_updated_at BEFORE UPDATE ON qm_forms
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS qm_form_versions (
  id            SERIAL PRIMARY KEY,
  form_id       INT          NOT NULL REFERENCES qm_forms(id) ON DELETE CASCADE,
  version       INT          NOT NULL,
  definition    JSONB        NOT NULL,
  published_at  TIMESTAMPTZ,                    -- NULL = draft (editable); set = frozen
  published_by  VARCHAR(128),
  created_by    VARCHAR(128),
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT qm_form_versions_version_chk CHECK (version >= 1),
  CONSTRAINT qm_form_versions_definition_chk CHECK (jsonb_typeof(definition) = 'object'),
  UNIQUE (form_id, version)
);
-- At most one draft per form.
CREATE UNIQUE INDEX IF NOT EXISTS uq_qm_form_versions_one_draft ON qm_form_versions (form_id) WHERE published_at IS NULL;

DROP TRIGGER IF EXISTS trg_qm_form_versions_updated_at ON qm_form_versions;
CREATE TRIGGER trg_qm_form_versions_updated_at BEFORE UPDATE ON qm_form_versions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- DB guard: a published version is frozen. Any UPDATE of a published row is refused (the backend only
-- updates drafts, and publishing is the UPDATE of a draft row, which stays allowed). Retiring a form is
-- qm_forms.retired_at, not this table, so it is not affected. DELETE is not guarded here: a used version
-- is protected by qm_evaluations.form_version_id ON DELETE RESTRICT.
CREATE OR REPLACE FUNCTION qm_form_versions_frozen() RETURNS trigger AS $$ BEGIN   -- BEGIN stays on this line: the migration checks refuse a line-leading BEGIN/COMMIT
  IF OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'qm_form_versions %: a published form version cannot be changed', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_qm_form_versions_frozen ON qm_form_versions;
CREATE TRIGGER trg_qm_form_versions_frozen BEFORE UPDATE ON qm_form_versions
  FOR EACH ROW EXECUTE FUNCTION qm_form_versions_frozen();

CREATE TABLE IF NOT EXISTS qm_form_queues (
  queue_id    INT NOT NULL PRIMARY KEY REFERENCES queues(id) ON DELETE CASCADE,   -- one form per queue
  form_id     INT NOT NULL REFERENCES qm_forms(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_qm_form_queues_form ON qm_form_queues (form_id);

CREATE TABLE IF NOT EXISTS qm_evaluations (
  id               BIGSERIAL PRIMARY KEY,
  call_uuid        VARCHAR(64)  NOT NULL,          -- calls.call_uuid (no FK, like call_wrapups)
  agent_id         VARCHAR(64)  NOT NULL,
  queue_name       VARCHAR(64),
  call_started_at  TIMESTAMPTZ,                    -- copy of calls.start_time (reports count by call time)
  form_id          INT          NOT NULL REFERENCES qm_forms(id) ON DELETE RESTRICT,
  form_version_id  INT          NOT NULL REFERENCES qm_form_versions(id) ON DELETE RESTRICT,
  evaluator_id     INT          REFERENCES users(id) ON DELETE SET NULL,
  evaluator_name   VARCHAR(128) NOT NULL,          -- snapshot (username)
  status           VARCHAR(20)  NOT NULL DEFAULT 'draft',
  score            NUMERIC(5,2),                   -- 0–100; 0 on a critical fail
  raw_score        NUMERIC(5,2),                   -- the score without the critical fail ("would have been")
  critical_fail    BOOLEAN      NOT NULL DEFAULT false,
  overall_comment  TEXT,
  submitted_at     TIMESTAMPTZ,                    -- first submit (the 7-day edit window starts here)
  acknowledged_at  TIMESTAMPTZ,
  disputed_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at       TIMESTAMPTZ,
  deleted_by       VARCHAR(128),
  delete_reason    VARCHAR(500),
  CONSTRAINT qm_evaluations_status_chk
    CHECK (status IN ('draft', 'submitted', 'acknowledged', 'disputed', 'dispute_answered')),
  CONSTRAINT qm_evaluations_score_chk CHECK (score IS NULL OR (score >= 0 AND score <= 100)),
  CONSTRAINT qm_evaluations_raw_score_chk CHECK (raw_score IS NULL OR (raw_score >= 0 AND raw_score <= 100)),
  CONSTRAINT qm_evaluations_submitted_chk CHECK (status = 'draft' OR submitted_at IS NOT NULL)
);
-- One live evaluation per call per form (drafts included); a deleted one frees the call.
CREATE UNIQUE INDEX IF NOT EXISTS uq_qm_evaluations_call_form_live
  ON qm_evaluations (call_uuid, form_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_qm_evaluations_agent ON qm_evaluations (agent_id, call_started_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_qm_evaluations_queue ON qm_evaluations (queue_name, call_started_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_qm_evaluations_started ON qm_evaluations (call_started_at DESC) WHERE deleted_at IS NULL;

DROP TRIGGER IF EXISTS trg_qm_evaluations_updated_at ON qm_evaluations;
CREATE TRIGGER trg_qm_evaluations_updated_at BEFORE UPDATE ON qm_evaluations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS qm_answers (
  id             BIGSERIAL PRIMARY KEY,
  evaluation_id  BIGINT       NOT NULL REFERENCES qm_evaluations(id) ON DELETE CASCADE,
  section_id     VARCHAR(32)  NOT NULL,
  question_id    VARCHAR(32)  NOT NULL,
  question_text  VARCHAR(300) NOT NULL,             -- copy, as it was in the evaluation's form version
  question_type  VARCHAR(10)  NOT NULL,
  max_points     INT,
  critical       BOOLEAN      NOT NULL DEFAULT false,
  value_text     VARCHAR(8),                        -- yes | no | na (yes_no) or na
  value_num      NUMERIC(6,2),                      -- 1–5 (scale) or points
  fraction       NUMERIC(7,6),                      -- share of full marks 0–1; NULL for N/A
  comment        TEXT,
  timestamp_sec  INT,
  CONSTRAINT qm_answers_type_chk CHECK (question_type IN ('yes_no', 'scale', 'points')),
  CONSTRAINT qm_answers_fraction_chk CHECK (fraction IS NULL OR (fraction >= 0 AND fraction <= 1)),
  CONSTRAINT qm_answers_timestamp_chk CHECK (timestamp_sec IS NULL OR (timestamp_sec >= 0 AND timestamp_sec <= 86400)),
  UNIQUE (evaluation_id, question_id)
);

CREATE TABLE IF NOT EXISTS qm_disputes (
  id               BIGSERIAL PRIMARY KEY,
  evaluation_id    BIGINT       NOT NULL UNIQUE REFERENCES qm_evaluations(id) ON DELETE CASCADE,  -- dispute once
  agent_id         VARCHAR(64)  NOT NULL,
  reason           TEXT         NOT NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  reply            TEXT,
  outcome          VARCHAR(16),
  replied_by_id    INT          REFERENCES users(id) ON DELETE SET NULL,
  replied_by_name  VARCHAR(128),
  replied_at       TIMESTAMPTZ,
  old_score        NUMERIC(5,2),
  new_score        NUMERIC(5,2),
  CONSTRAINT qm_disputes_outcome_chk CHECK (outcome IS NULL OR outcome IN ('score_stays', 'score_changed')),
  CONSTRAINT qm_disputes_reply_chk CHECK ((replied_at IS NULL) = (outcome IS NULL))
);
