-- ── F-1a D3: immediate revocation — "sessions valid after" per staff user and agent ──
-- Adds (additive; no existing row or column changes, no backfill):
--   users.sessions_valid_after  — sign-in tokens issued (iat) before this moment are
--   agents.sessions_valid_after    refused (password reset / PIN reset end older sessions).
--   NULL = no cut-off (every existing session keeps working after the upgrade).
--
-- Rollback: a code revert simply ignores the columns; they can stay in place.
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- Idempotent: safe on fresh and existing databases and safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE users  ADD COLUMN IF NOT EXISTS sessions_valid_after TIMESTAMPTZ NULL;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS sessions_valid_after TIMESTAMPTZ NULL;
