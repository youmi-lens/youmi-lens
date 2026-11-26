-- PENDING REVIEW — NOT APPLIED TO STAGING OR PRODUCTION.
-- Rollback for supabase/pending-review/20261126000000_db_clock_processing_leases.sql.
-- Safe rollback order:
--   1. Drain and roll back backend application servers to a revision that does
--      NOT call public.acquire_processing_lease / public.renew_processing_lease
--      FIRST (workers fail closed if these RPCs are dropped while active).
--   2. Then execute these DROP FUNCTION statements. No table data is touched.
drop function if exists public.renew_processing_lease(uuid, uuid, integer);
drop function if exists public.acquire_processing_lease(uuid, uuid, uuid, integer);
