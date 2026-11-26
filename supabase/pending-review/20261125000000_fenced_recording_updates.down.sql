-- PENDING REVIEW — NOT APPLIED TO STAGING OR PRODUCTION.
-- Rollback for supabase/pending-review/20261125000000_fenced_recording_updates.sql.
-- Safe rollback order:
--   1. Roll back backend application servers to a revision that does NOT require
--      public.fenced_update_recording FIRST (fenced servers fail closed if dropped).
--   2. Then execute this DROP FUNCTION statement. No table data is touched.
drop function if exists public.fenced_update_recording(uuid, uuid, uuid, jsonb);
