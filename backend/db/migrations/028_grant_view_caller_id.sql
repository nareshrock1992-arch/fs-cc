-- ── F-1b D1: keep today's view for existing supervisors (data only, runs ONCE) ──
-- From F-1b on, a supervisor sees full caller numbers only with the `view_caller_id`
-- permission ("See full caller number"); without it they see "•••• 4567". Every
-- supervisor that exists at upgrade time saw full numbers before, so this grants the
-- permission to them once. Admins see full numbers by role and need no grant.
--
-- The migration runner records this file in schema_migrations, so it never runs again:
-- an admin who later removes the permission from a supervisor is not overridden, and
-- supervisors created after the upgrade start without it (least privilege).
--
-- Rollback: a code revert ignores the permission for masking; the extra array entry is
-- harmless (it already existed for the pre-queue monitor).
-- No BEGIN/COMMIT: the migration runner wraps this file in one transaction.
-- ─────────────────────────────────────────────────────────────────────────────

UPDATE users
   SET permissions = array_append(permissions, 'view_caller_id')
 WHERE role = 'supervisor'
   AND NOT ('view_caller_id' = ANY(permissions));
