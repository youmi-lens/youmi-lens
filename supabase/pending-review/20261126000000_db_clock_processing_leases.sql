-- PENDING REVIEW — NOT APPLIED TO STAGING OR PRODUCTION.
--
-- Milestone M1B-R1: Database-Authoritative Processing Lease RPCs.
--
-- Eliminates worker-clock skew vulnerabilities in lease acquisition, takeover,
-- and renewal:
--   1. public.acquire_processing_lease(uuid, uuid, uuid, integer)
--      Atomically inserts a new lease row or reclaims an expired lease row in
--      one statement using PostgreSQL clock_timestamp() evaluated AFTER row
--      locking. An ahead-clock worker cannot prematurely take over a valid lease.
--   2. public.renew_processing_lease(uuid, uuid, integer)
--      Locks the lease row (FOR NO KEY UPDATE), checks lease_token and live
--      clock_timestamp() expiry AFTER acquiring the lock, and extends
--      lease_expires_at using PostgreSQL clock_timestamp(). A behind-clock
--      worker cannot revive an expired lease, and a renewal blocked on a row
--      lock until after expiry is rejected.
--
-- Prerequisites:
--   - supabase/migrations/20260828210318_processing_recovery_contract.sql
--
-- Rollback:
--   - supabase/pending-review/20261126000000_db_clock_processing_leases.down.sql

create or replace function public.acquire_processing_lease(
  p_recording_id uuid,
  p_user_id uuid,
  p_lease_token uuid,
  p_ttl_ms integer default 600000
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease_token uuid;
  v_now timestamptz;
  v_expires_at timestamptz;
  v_reclaimed boolean := false;
begin
  if p_recording_id is null or p_user_id is null or p_lease_token is null then
    raise exception 'acquire_processing_lease: recording_id, user_id, and lease_token are required'
      using errcode = '22023';
  end if;

  if p_ttl_ms is null or p_ttl_ms <= 0 or p_ttl_ms > 86400000 then
    raise exception 'acquire_processing_lease: p_ttl_ms must be between 1 and 86400000'
      using errcode = '22023';
  end if;

  -- Atomic insert-or-reclaim under PostgreSQL row locking.
  -- When a conflict occurs on recording_id, PostgreSQL acquires the row lock
  -- first and then evaluates the WHERE predicate against the latest committed
  -- row using live database clock_timestamp().
  insert into public.recording_processing_leases (
    recording_id,
    user_id,
    lease_token,
    lease_expires_at,
    updated_at
  )
  values (
    p_recording_id,
    p_user_id,
    p_lease_token,
    clock_timestamp() + make_interval(secs => p_ttl_ms / 1000.0),
    clock_timestamp()
  )
  on conflict (recording_id) do update
    set user_id = excluded.user_id,
        lease_token = excluded.lease_token,
        lease_expires_at = clock_timestamp() + make_interval(secs => p_ttl_ms / 1000.0),
        updated_at = clock_timestamp()
    where public.recording_processing_leases.lease_expires_at <= clock_timestamp()
  returning lease_token, lease_expires_at, (xmax <> 0)
    into v_lease_token, v_expires_at, v_reclaimed;

  if found and v_lease_token = p_lease_token then
    -- On a fresh INSERT that waited on a concurrent uncommitted INSERT which
    -- rolled back, VALUES(...) was evaluated BEFORE the lock wait. Recompute
    -- lease_expires_at AFTER ownership is acquired so the winner always
    -- receives its full intended TTL.
    if not coalesce(v_reclaimed, false) then
      v_now := clock_timestamp();
      v_expires_at := v_now + make_interval(secs => p_ttl_ms / 1000.0);
      update public.recording_processing_leases
         set lease_expires_at = v_expires_at,
             updated_at = v_now
       where recording_id = p_recording_id
         and lease_token = p_lease_token;
    end if;

    return jsonb_build_object(
      'acquired', true,
      'reclaimed', coalesce(v_reclaimed, false),
      'expires_at', v_expires_at,
      'reason', case when coalesce(v_reclaimed, false) then 'reclaimed' else 'acquired' end
    );
  end if;

  return jsonb_build_object(
    'acquired', false,
    'reclaimed', false,
    'reason', 'lease_active'
  );
end;
$$;

create or replace function public.renew_processing_lease(
  p_recording_id uuid,
  p_lease_token uuid,
  p_ttl_ms integer default 600000
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease_token uuid;
  v_lease_expires_at timestamptz;
  v_now timestamptz;
  v_expires_at timestamptz;
begin
  if p_recording_id is null or p_lease_token is null then
    raise exception 'renew_processing_lease: recording_id and lease_token are required'
      using errcode = '22023';
  end if;

  if p_ttl_ms is null or p_ttl_ms <= 0 or p_ttl_ms > 86400000 then
    raise exception 'renew_processing_lease: p_ttl_ms must be between 1 and 86400000'
      using errcode = '22023';
  end if;

  -- Lock the lease row first (FOR NO KEY UPDATE), then check token and live
  -- database clock_timestamp() so a renewal blocked on a row lock until after
  -- expiry can never revive an expired lease.
  select l.lease_token, l.lease_expires_at
    into v_lease_token, v_lease_expires_at
    from public.recording_processing_leases l
   where l.recording_id = p_recording_id
     for no key update;

  if not found or v_lease_token <> p_lease_token then
    return jsonb_build_object(
      'renewed', false,
      'reason', 'lease_lost'
    );
  end if;

  v_now := clock_timestamp();
  if v_lease_expires_at <= v_now then
    return jsonb_build_object(
      'renewed', false,
      'reason', 'lease_expired'
    );
  end if;

  v_expires_at := v_now + make_interval(secs => p_ttl_ms / 1000.0);

  update public.recording_processing_leases
     set lease_expires_at = v_expires_at,
         updated_at = v_now
   where recording_id = p_recording_id
     and lease_token = p_lease_token;

  return jsonb_build_object(
    'renewed', true,
    'reason', 'renewed',
    'expires_at', v_expires_at
  );
end;
$$;

comment on function public.acquire_processing_lease(uuid, uuid, uuid, integer) is
  'Atomically acquires or reclaims an expired processing lease using PostgreSQL clock_timestamp(). Service-role only.';
comment on function public.renew_processing_lease(uuid, uuid, integer) is
  'Locks and renews an active processing lease using PostgreSQL clock_timestamp(). Never revives an expired lease. Service-role only.';

revoke all on function public.acquire_processing_lease(uuid, uuid, uuid, integer) from public;
revoke all on function public.acquire_processing_lease(uuid, uuid, uuid, integer) from anon, authenticated;
grant execute on function public.acquire_processing_lease(uuid, uuid, uuid, integer) to service_role;

revoke all on function public.renew_processing_lease(uuid, uuid, integer) from public;
revoke all on function public.renew_processing_lease(uuid, uuid, integer) from anon, authenticated;
grant execute on function public.renew_processing_lease(uuid, uuid, integer) to service_role;
