import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'

const pendingDir = new URL('../supabase/pending-review/', import.meta.url)
const upSql = readFileSync(new URL('20261125000000_fenced_recording_updates.sql', pendingDir), 'utf8')
const downSql = readFileSync(new URL('20261125000000_fenced_recording_updates.down.sql', pendingDir), 'utf8')
const recoverySql = readFileSync(
  new URL('../supabase/migrations/20260828210318_processing_recovery_contract.sql', import.meta.url),
  'utf8',
)
const executable = upSql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')

describe('fenced_update_recording migration static contract (pending review, not applied)', () => {
  it('stays under supabase/pending-review and is absent from supabase/migrations', () => {
    const applied = readdirSync(new URL('../supabase/migrations/', import.meta.url))
    expect(applied.some((file) => file.includes('fenced_recording_updates'))).toBe(false)
    expect(existsSync(new URL('20261125000000_fenced_recording_updates.sql', pendingDir))).toBe(true)
    expect(existsSync(new URL('20261125000000_fenced_recording_updates.down.sql', pendingDir))).toBe(true)
  })

  it('locks the lease row (FOR NO KEY UPDATE), checks token and live clock_timestamp() expiry, then updates recordings in one transaction', () => {
    const lockIdx = executable.indexOf('for no key update')
    const expiryIdx = executable.indexOf('v_lease_expires_at <= clock_timestamp()')
    const writeIdx = executable.indexOf('update public.recordings')
    expect(lockIdx).toBeGreaterThan(0)
    expect(expiryIdx).toBeGreaterThan(lockIdx)
    expect(writeIdx).toBeGreaterThan(expiryIdx)
    expect(executable).not.toContain('v_lease_expires_at <= now()')
    expect(executable).toContain("jsonb_build_object('applied', false, 'reason', 'lease_lost')")
    expect(executable).toContain("jsonb_build_object('applied', false, 'reason', 'lease_expired')")
  })

  it('uses SECURITY DEFINER with pinned search_path and service_role-only execute privileges', () => {
    expect(executable).toMatch(/security definer/i)
    expect(executable).toMatch(/set search_path = public, pg_temp/)
    expect(executable).toMatch(/revoke all on function public\.fenced_update_recording\(uuid, uuid, uuid, jsonb\) from public/)
    expect(executable).toMatch(/revoke all on function public\.fenced_update_recording\(uuid, uuid, uuid, jsonb\) from anon, authenticated/)
    expect(executable).toMatch(/grant execute on function public\.fenced_update_recording\(uuid, uuid, uuid, jsonb\) to service_role/)
  })

  it('enforces strict required vs optional allow-lists and rejects empty or disallowed patches', () => {
    const reqMatch = executable.match(/v_required_allowed constant text\[\] := array\[([\s\S]*?)\];/)
    const optMatch = executable.match(/v_optional_allowed constant text\[\] := array\[([\s\S]*?)\];/)
    expect(reqMatch).not.toBeNull()
    expect(optMatch).not.toBeNull()
    const combined = `${reqMatch[1]}\n${optMatch[1]}`
    for (const forbidden of ['id', 'user_id', 'storage_path', 'duration_sec', 'course', 'course_id', 'title', 'created_at']) {
      expect(combined).not.toContain(`'${forbidden}'`)
    }
    for (const required of ['transcript', 'summary_en', 'summary_zh', 'source_summary', 'translated_summary', 'ai_status', 'ai_error', 'ai_updated_at']) {
      expect(reqMatch[1]).toContain(`'${required}'`)
    }
    for (const optional of ['transcript_raw', 'translated_transcript', 'transcript_zh', 'transcript_ready', 'summary_ready', 'translation_ready', 'ai_pipeline_timing']) {
      expect(optMatch[1]).toContain(`'${optional}'`)
    }
    expect(executable).toContain('is not writable by processing jobs')
    expect(executable).toContain('patch must contain at least one column')
    expect(executable).toContain("'missing_required_columns'")
    expect(executable).toContain("'no_writable_columns'")
    expect(executable).toContain("'skipped_optional'")
  })

  it('does not delete, truncate, drop, or touch any billing/subscription/entitlement tables', () => {
    expect(executable).not.toMatch(/\bdelete\b|\btruncate\b|\bdrop\b/i)
    expect(executable).not.toMatch(/beta_usage|subscription|entitlement|stripe|price|quota/i)
  })

  it('rollback only drops public.fenced_update_recording', () => {
    const statements = downSql
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('--'))
    expect(statements).toEqual(['drop function if exists public.fenced_update_recording(uuid, uuid, uuid, jsonb);'])
  })
})

describe('fenced_update_recording SQL execution (in-process PostgreSQL)', () => {
  const U = '00000000-0000-4000-8000-0000000000a1'
  const R = '00000000-0000-4000-8000-0000000000b1'
  const TA = '11111111-1111-4111-8111-111111111111'
  const TB = '22222222-2222-4222-8222-222222222222'

  async function makePg() {
    const db = new PGlite()
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create schema auth;
      create table auth.users(id uuid primary key);
      create table public.recordings(
        id uuid primary key,
        user_id uuid not null references auth.users(id),
        storage_path text,
        transcript text,
        translated_transcript text,
        transcript_zh text,
        summary_en text,
        summary_zh text,
        source_summary text,
        translated_summary text,
        ai_status text,
        ai_error text,
        ai_updated_at timestamptz,
        transcript_ready boolean,
        summary_ready boolean,
        translation_ready boolean,
        ai_pipeline_timing jsonb
      );
      create table public.beta_usage(
        id bigserial primary key,
        user_id uuid not null,
        recording_id uuid,
        action_type text not null,
        duration_sec integer,
        billable_minutes integer
      );
      grant usage on schema public to anon, authenticated, service_role;
      grant all on all tables in schema public to service_role;
    `)
    await db.exec(recoverySql)
    await db.exec(upSql)
    await db.query('insert into auth.users values ($1)', [U])
    await db.query(
      "insert into public.recordings(id, user_id, storage_path, transcript, ai_status) values ($1, $2, 'u/r.webm', 'CANON', 'summarizing')",
      [R, U],
    )
    return db
  }

  it('applies writes for an active owner, skips absent optional columns (transcript_raw), and rejects expired or transferred leases', async () => {
    const db = await makePg()
    try {
      await db.query(
        "insert into public.recording_processing_leases(recording_id, user_id, lease_token, lease_expires_at) values ($1, $2, $3, now() + interval '10 minutes')",
        [R, U, TA],
      )

      const ok = await db.query(
        'select public.fenced_update_recording($1, $2, $3, $4::jsonb) as r',
        [R, U, TA, JSON.stringify({ transcript_raw: 'RAW', transcript: 'CANON-2', ai_status: 'done', source_summary: 'S-A' })],
      )
      expect(ok.rows[0].r.applied).toBe(true)
      expect(ok.rows[0].r.columns).toContain('transcript')
      expect(ok.rows[0].r.columns).not.toContain('transcript_raw')
      expect(ok.rows[0].r.skipped_optional).toEqual(['transcript_raw'])

      // Patch with ONLY an absent optional column must NOT return applied:true
      const onlyOptionalAbsent = await db.query(
        'select public.fenced_update_recording($1, $2, $3, $4::jsonb) as r',
        [R, U, TA, JSON.stringify({ transcript_raw: 'RAW-ONLY' })],
      )
      expect(onlyOptionalAbsent.rows[0].r).toEqual({
        applied: false,
        reason: 'no_writable_columns',
        skipped_optional: ['transcript_raw'],
      })

      // Expired lease without takeover -> rejected with lease_expired
      await db.query("update public.recording_processing_leases set lease_expires_at = now() - interval '1 second' where recording_id = $1", [R])
      const expired = await db.query(
        'select public.fenced_update_recording($1, $2, $3, $4::jsonb) as r',
        [R, U, TA, JSON.stringify({ ai_status: 'failed', ai_error: 'late' })],
      )
      expect(expired.rows[0].r).toEqual({ applied: false, reason: 'lease_expired' })

      // Transferred lease -> rejected with lease_lost
      await db.query(
        "update public.recording_processing_leases set lease_token = $2, lease_expires_at = now() + interval '10 minutes' where recording_id = $1",
        [R, TB],
      )
      const lost = await db.query(
        'select public.fenced_update_recording($1, $2, $3, $4::jsonb) as r',
        [R, U, TA, JSON.stringify({ ai_status: 'failed', ai_error: 'stale' })],
      )
      expect(lost.rows[0].r).toEqual({ applied: false, reason: 'lease_lost' })

      const row = (await db.query('select ai_status, source_summary, ai_error from public.recordings where id = $1', [R])).rows[0]
      expect(row).toEqual({ ai_status: 'done', source_summary: 'S-A', ai_error: null })
    } finally {
      await db.close()
    }
  })

  it('rejects disallowed columns, empty patches, and anon/authenticated callers, and supports clean rollback', async () => {
    const db = await makePg()
    try {
      await db.query(
        "insert into public.recording_processing_leases(recording_id, user_id, lease_token, lease_expires_at) values ($1, $2, $3, now() + interval '10 minutes')",
        [R, U, TA],
      )

      await expect(
        db.query('select public.fenced_update_recording($1, $2, $3, $4::jsonb)', [R, U, TA, JSON.stringify({ user_id: U })]),
      ).rejects.toThrow(/not writable by processing jobs/)

      await expect(
        db.query('select public.fenced_update_recording($1, $2, $3, $4::jsonb)', [R, U, TA, JSON.stringify({})]),
      ).rejects.toThrow(/at least one column/)

      for (const role of ['anon', 'authenticated']) {
        await db.exec(`set role ${role}`)
        await expect(
          db.query('select public.fenced_update_recording($1, $2, $3, $4::jsonb)', [R, U, TA, JSON.stringify({ ai_status: 'done' })]),
        ).rejects.toThrow(/permission denied/)
        await db.exec('reset role')
      }

      await db.exec(downSql)
      await expect(
        db.query('select public.fenced_update_recording($1, $2, $3, $4::jsonb)', [R, U, TA, JSON.stringify({ ai_status: 'done' })]),
      ).rejects.toThrow(/does not exist/)
    } finally {
      await db.close()
    }
  })

  it('fails closed (missing_required_columns) when a required processing column is absent in the schema', async () => {
    const db = await makePg()
    try {
      await db.query(
        "insert into public.recording_processing_leases(recording_id, user_id, lease_token, lease_expires_at) values ($1, $2, $3, now() + interval '10 minutes')",
        [R, U, TA],
      )
      await db.exec('alter table public.recordings drop column source_summary')

      const missingReq = await db.query(
        'select public.fenced_update_recording($1, $2, $3, $4::jsonb) as r',
        [R, U, TA, JSON.stringify({ source_summary: 'S-NEW', ai_status: 'done' })],
      )
      expect(missingReq.rows[0].r).toEqual({
        applied: false,
        reason: 'missing_required_columns',
        missing_required: ['source_summary'],
      })

      // Ensure ai_status was NOT partially updated when source_summary was missing
      const row = (await db.query('select ai_status from public.recordings where id = $1', [R])).rows[0]
      expect(row.ai_status).toBe('summarizing')
    } finally {
      await db.close()
    }
  })
})
