-- ── 0d PR 1: server-side sign-in sessions for staff (portal) and agents (desk) ──
-- Brief: FS-ENGINEERING/feature-briefs/fscc-0d-sessions-revocation.md §2.1, §2a.
-- One row per sign-in. The token carries `sid`; every request checks this row
-- (middleware/auth.js → principalService.js), so ending a row cuts the device off at once.
--   kind      'staff' (users.id in user_id) | 'agent' (agents.id in agent_pk) — exactly one is set
--   app       'portal' | 'desk'
--   end_kind  logout | ended | expired | idle | revoked | renewed   (NULL while the session is open;
--             renewed = replaced by an in-place sign-in of the same person, §8 Renew)
--   ended_by  display name of who ended it ('system' for jobs / cut-offs), never a token
-- The agent's mod_callcenter name is read by joining agents on agent_pk (no snapshot column).
-- Name: `agent_sessions` already exists (Live Agents login periods) → `login_sessions`.
--
-- Additive: no existing table or column changes. Rollback: old code ignores the table
-- (see brief §2a.18 for the rollback runbook).
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- Idempotent: safe on fresh and existing databases and safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS login_sessions (
  sid             UUID         PRIMARY KEY,
  kind            VARCHAR(8)   NOT NULL,
  user_id         INT          NULL REFERENCES users(id)  ON DELETE CASCADE,
  agent_pk        INT          NULL REFERENCES agents(id) ON DELETE CASCADE,
  app             VARCHAR(8)   NOT NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_active_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ  NOT NULL,
  ip              INET         NULL,
  user_agent      VARCHAR(512) NULL,
  browser         VARCHAR(40)  NULL,
  os              VARCHAR(40)  NULL,
  device          VARCHAR(20)  NULL,
  ended_at        TIMESTAMPTZ  NULL,
  end_kind        VARCHAR(10)  NULL,
  ended_by        VARCHAR(128) NULL,
  ended_by_ip     INET         NULL,
  end_reason      VARCHAR(200) NULL,
  CONSTRAINT login_sessions_kind_chk     CHECK (kind IN ('staff', 'agent')),
  CONSTRAINT login_sessions_app_chk      CHECK (app IN ('portal', 'desk')),
  CONSTRAINT login_sessions_person_chk   CHECK (
    (kind = 'staff' AND user_id IS NOT NULL AND agent_pk IS NULL) OR
    (kind = 'agent' AND agent_pk IS NOT NULL AND user_id IS NULL)),
  CONSTRAINT login_sessions_ended_chk    CHECK ((ended_at IS NULL) = (end_kind IS NULL))
);

-- end_kind values (§8 Renew added 'renewed'). Dropped and re-added so a re-run always leaves this list.
ALTER TABLE login_sessions DROP CONSTRAINT IF EXISTS login_sessions_end_kind_chk;
ALTER TABLE login_sessions ADD CONSTRAINT login_sessions_end_kind_chk
  CHECK (end_kind IS NULL OR end_kind IN ('logout', 'ended', 'expired', 'idle', 'revoked', 'renewed'));

-- Open rows: per person (sign-out-others, cut-offs, last-desk-session count) and by expiry (job).
CREATE INDEX IF NOT EXISTS idx_login_sessions_user_open  ON login_sessions (user_id)    WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_login_sessions_agent_open ON login_sessions (agent_pk)   WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_login_sessions_open_exp   ON login_sessions (expires_at) WHERE ended_at IS NULL;
-- Ended rows: Recently ended list (PR 2) and the daily history clean-up.
CREATE INDEX IF NOT EXISTS idx_login_sessions_ended      ON login_sessions (ended_at)   WHERE ended_at IS NOT NULL;
