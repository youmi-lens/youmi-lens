-- PENDING REVIEW — NOT APPLIED TO STAGING OR PRODUCTION.
-- Lives under supabase/pending-review/ so no migration runner applies it automatically.
-- Rollback: supabase/pending-review/20261125000000_fenced_recording_updates.down.sql
--
-- Atomic PostgreSQL lease fencing for post-recording processing (Milestone 1A).
--
-- Problem:
--   Processing workers acquire a lease in public.recording_processing_leases,
--   but subsequent writes to public.recordings were unfiltered by lease ownership
--   or expiration. A slow or partitioned worker whose lease expired or was taken
--   over could land a late success, failure, transcript, translation, or no-speech
--   write on top of a newer worker's result.
--
-- Solution:
--   Every processing-owned write to public.recordings routes through
--   public.fenced_update_recording(p_recording_id, p_user_id, p_lease_token, p_patch).
--   Within a SINGLE database transaction:
--     1. Validates arguments and rejects any patch key outside a strict allow-list.
--     2. Locks the lease row in public.recording_processing_leases (FOR NO KEY UPDATE)
--        for (p_recording_id, p_user_id).
--     3. Verifies lease_token = p_lease_token AND lease_expires_at > now() using
--        PostgreSQL's authoritative database clock.
--     4. Updates public.recordings for (p_recording_id, p_user_id) using only the
--        validated columns that exist in the deployment schema.
--
-- Lock order (deadlock-free):
--   Always public.recording_processing_leases (row) -> public.recordings (row).
--   Takeover, renewal, release, and fenced writes all lock the lease row first and
--   never hold a recordings row lock while acquiring a lease row lock.
--
-- Authorization:
--   SECURITY DEFINER with pinned search_path = public, pg_temp; REVOKE ALL from
--   PUBLIC, anon, authenticated; GRANT EXECUTE to service_role only.

create or replace function public.fenced_update_recording(
  p_recording_id uuid,
  p_user_id uuid,
  p_lease_token uuid,
  p_patch jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- Strict allow-list of processing-owned columns on public.recordings.
  -- Any key outside this set raises an exception (never silently ignored).
  v_allowed constant text[] := array[
    'transcript', 'transcript_raw', 'translated_transcript', 'transcript_zh',
    'summary_en', 'summary_zh', 'source_summary', 'translated_summary',
    'ai_status', 'ai_error', 'ai_updated_at',
    'transcript_ready', 'summary_ready', 'translation_ready', 'ai_pipeline_timing'
  ];
  v_key text;
  v_key_count integer := 0;
  v_lease_token uuid;
  v_lease_expires_at timestamptz;
  v_cols text[];
  v_sets text;
  v_rows integer;
begin
  if p_recording_id is null
     or p_user_id is null
     or p_lease_token is null
     or p_patch is null
     or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'fenced_update_recording: invalid arguments' using errcode = '22023';
  end if;

  for v_key in select jsonb_object_keys(p_patch) loop
    v_key_count := v_key_count + 1;
    if not (v_key = any (v_allowed)) then
      raise exception 'fenced_update_recording: column % is not writable by processing jobs', v_key
        using errcode = '22023';
    end if;
  end loop;

  if v_key_count = 0 then
    raise exception 'fenced_update_recording: patch must contain at least one column'
      using errcode = '22023';
  end if;

  -- 1. Lock the lease row first (FOR NO KEY UPDATE) and verify ownership + DB-clock expiry.
  select l.lease_token, l.lease_expires_at
    into v_lease_token, v_lease_expires_at
    from public.recording_processing_leases l
   where l.recording_id = p_recording_id
     and l.user_id = p_user_id
     for no key update;

  if not found or v_lease_token <> p_lease_token then
    return jsonb_build_object('applied', false, 'reason', 'lease_lost');
  end if;

  if v_lease_expires_at <= now() then
    return jsonb_build_object('applied', false, 'reason', 'lease_expired');
  end if;

  -- 2. Resolve allow-listed columns present in this deployment's public.recordings schema.
  -- Optional columns (e.g. transcript_raw or v1 pipeline flags) absent in a given
  -- deployment are skipped cleanly without weakening the allow-list check above.
  select array_agg(c.column_name::text order by c.ordinal_position)
    into v_cols
    from information_schema.columns c
   where c.table_schema = 'public'
     and c.table_name = 'recordings'
     and c.column_name = any (v_allowed)
     and p_patch ? c.column_name;

  if v_cols is null then
    return jsonb_build_object('applied', false, 'reason', 'no_writable_columns');
  end if;

  select string_agg(format('%1$I = r.%1$I', col), ', ')
    into v_sets
    from unnest(v_cols) as col;

  -- 3. Apply the recordings update inside the same transaction while holding the lease lock.
  execute format(
    'update public.recordings t set %s '
    'from (select * from jsonb_populate_record(null::public.recordings, $1)) r '
    'where t.id = $2 and t.user_id = $3',
    v_sets
  ) using p_patch, p_recording_id, p_user_id;

  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return jsonb_build_object('applied', false, 'reason', 'recording_not_found');
  end if;

  return jsonb_build_object(
    'applied', true,
    'reason', 'applied',
    'columns', to_jsonb(v_cols)
  );
end;
$$;

comment on function public.fenced_update_recording(uuid, uuid, uuid, jsonb) is
  'Atomically verifies non-expired lease ownership (DB clock, FOR NO KEY UPDATE) and updates allow-listed processing columns on public.recordings.';

revoke all on function public.fenced_update_recording(uuid, uuid, uuid, jsonb) from public;
revoke all on function public.fenced_update_recording(uuid, uuid, uuid, jsonb) from anon, authenticated;
grant execute on function public.fenced_update_recording(uuid, uuid, uuid, jsonb) to service_role;
