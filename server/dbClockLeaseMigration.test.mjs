import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'

const pendingDir = new URL('../supabase/pending-review/', import.meta.url)
const upSql = readFileSync(new URL('20261126000000_db_clock_processing_leases.sql', pendingDir), 'utf8')
const downSql = readFileSync(new URL('20261126000000_db_clock_processing_leases.down.sql', pendingDir), 'utf8')
const recoverySql = readFileSync(
  new URL('../supabase/migrations/20260828210318_processing_recovery_contract.sql', import.meta.url),
  'utf8',
)
const fencedSql = readFileSync(new URL('20261125000000_fenced_recording_updates.sql', pendingDir), 'utf8')

const executable = upSql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')

describe('db-clock processing lease RPC migration static contract (pending review, not applied)', () => {
  it('stays under supabase/pending-review and is absent from supabase/migrations', () => {
    const applied = readdirSync(new URL('../supabase/migrations/', import.meta.url))
    expect(applied.some((f) => f.includes('db_clock_processing_leases'))).toBe(false)
    expect(existsSync(new URL('20261126000000_db_clock_processing_leases.sql', pendingDir))).toBe(true)
    expect(existsSync(new URL('20261126000000_db_clock_processing_leases.down.sql', pendingDir))).toBe(true)
  })

  it('uses SECURITY DEFINER, fixed empty search_path, clock_timestamp(), FOR NO KEY UPDATE, and service_role-only grants', () => {
    expect(executable).toContain('security definer')
    expect(executable).toContain("set search_path = ''")
    expect(executable).toContain('clock_timestamp()')
    expect(executable).toContain('for no key update')
    expect(executable).toContain('if not coalesce(v_reclaimed, false) then')
    expect(executable).not.toMatch(/\bnow\(\)/)
    expect(executable).toMatch(/revoke all on function public\.acquire_processing_lease\(uuid, uuid, uuid, integer\) from public/)
    expect(executable).toMatch(/revoke all on function public\.acquire_processing_lease\(uuid, uuid, uuid, integer\) from anon, authenticated/)
    expect(executable).toMatch(/grant execute on function public\.acquire_processing_lease\(uuid, uuid, uuid, integer\) to service_role/)
    expect(executable).toMatch(/revoke all on function public\.renew_processing_lease\(uuid, uuid, integer\) from public/)
    expect(executable).toMatch(/revoke all on function public\.renew_processing_lease\(uuid, uuid, integer\) from anon, authenticated/)
    expect(executable).toMatch(/grant execute on function public\.renew_processing_lease\(uuid, uuid, integer\) to service_role/)
  })

  it('rollback drops only the two new lease RPCs', () => {
    const stmts = downSql
      .split('\n')
      .filter((l) => l.trim() && !l.trim().startsWith('--'))
    expect(stmts).toEqual([
      'drop function if exists public.renew_processing_lease(uuid, uuid, integer);',
      'drop function if exists public.acquire_processing_lease(uuid, uuid, uuid, integer);',
    ])
  })
})

describe('db-clock processing lease RPC execution (PGlite)', () => {
  async function bootDb() {
    const db = new PGlite()
    await db.exec(`
      do $$ begin
        create role anon;
        create role authenticated;
        create role service_role;
      exception when duplicate_object then null;
      end $$;
      create schema if not exists auth;
      create table if not exists auth.users (id uuid primary key);
      create table public.recordings (
        id uuid primary key,
        user_id uuid not null,
        ai_status text default 'pending',
        ai_error text,
        ai_updated_at timestamptz,
        transcript text,
        transcript_raw text,
        transcript_ready boolean default false,
        summary_en text,
        summary_zh text,
        source_summary text,
        translated_summary text,
        translated_transcript text,
        summary_ready boolean default false,
        translation_ready boolean default false,
        ai_pipeline_timing jsonb
      );
      create table public.beta_usage (id serial primary key, user_id uuid, idempotency_key text);
    `)
    await db.exec(recoverySql)
    await db.exec(fencedSql)
    await db.exec(upSql)
    return db
  }

  it('blocks premature takeover and expired-lease revival, and enforces service_role-only execution', async () => {
    const db = await bootDb()
    try {
      const U = '00000000-0000-4000-8000-000000000001'
      const R = '11111111-1111-4111-8111-111111111111'
      const TA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const TB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      await db.query('insert into auth.users(id) values ($1)', [U])
      await db.query('insert into public.recordings(id, user_id) values ($1, $2)', [R, U])

      // 1. Initial acquire succeeds
      const a1 = (await db.query('select public.acquire_processing_lease($1, $2, $3, $4) as r', [R, U, TA, 600_000])).rows[0].r
      expect(a1).toMatchObject({ acquired: true, reclaimed: false, reason: 'acquired' })

      // 2. Second worker cannot prematurely take over active lease
      const b1 = (await db.query('select public.acquire_processing_lease($1, $2, $3, $4) as r', [R, U, TB, 600_000])).rows[0].r
      expect(b1).toMatchObject({ acquired: false, reclaimed: false, reason: 'lease_active' })

      // 3. Valid owner can renew; non-owner rejected
      const rBad = (await db.query('select public.renew_processing_lease($1, $2, $3) as r', [R, TB, 600_000])).rows[0].r
      expect(rBad).toMatchObject({ renewed: false, reason: 'lease_lost' })
      const rOk = (await db.query('select public.renew_processing_lease($1, $2, $3) as r', [R, TA, 600_000])).rows[0].r
      expect(rOk).toMatchObject({ renewed: true, reason: 'renewed' })

      // 4. Expired lease cannot be revived by renewal and fails fenced_update_recording
      await db.query("update public.recording_processing_leases set lease_expires_at = clock_timestamp() - interval '60 seconds' where recording_id = $1", [R])
      const rExp = (await db.query('select public.renew_processing_lease($1, $2, $3) as r', [R, TA, 600_000])).rows[0].r
      expect(rExp).toMatchObject({ renewed: false, reason: 'lease_expired' })
      const wExp = (await db.query('select public.fenced_update_recording($1, $2, $3, $4::jsonb) as r', [R, U, TA, JSON.stringify({ ai_status: 'done' })])).rows[0].r
      expect(wExp).toMatchObject({ applied: false, reason: 'lease_expired' })

      // 5. New worker can reclaim expired lease; displaced worker cannot renew or write
      const b2 = (await db.query('select public.acquire_processing_lease($1, $2, $3, $4) as r', [R, U, TB, 600_000])).rows[0].r
      expect(b2).toMatchObject({ acquired: true, reclaimed: true, reason: 'reclaimed' })
      const rStale = (await db.query('select public.renew_processing_lease($1, $2, $3) as r', [R, TA, 600_000])).rows[0].r
      expect(rStale).toMatchObject({ renewed: false, reason: 'lease_lost' })
      const wStale = (await db.query('select public.fenced_update_recording($1, $2, $3, $4::jsonb) as r', [R, U, TA, JSON.stringify({ ai_status: 'done' })])).rows[0].r
      expect(wStale).toMatchObject({ applied: false, reason: 'lease_lost' })

      // 6. Unauthorized anon/authenticated cannot execute either RPC
      const privs = (await db.query(`
        select
          has_function_privilege('anon', 'public.acquire_processing_lease(uuid,uuid,uuid,integer)', 'EXECUTE') as anon_acq,
          has_function_privilege('authenticated', 'public.acquire_processing_lease(uuid,uuid,uuid,integer)', 'EXECUTE') as auth_acq,
          has_function_privilege('service_role', 'public.acquire_processing_lease(uuid,uuid,uuid,integer)', 'EXECUTE') as svc_acq,
          has_function_privilege('anon', 'public.renew_processing_lease(uuid,uuid,integer)', 'EXECUTE') as anon_ren,
          has_function_privilege('authenticated', 'public.renew_processing_lease(uuid,uuid,integer)', 'EXECUTE') as auth_ren,
          has_function_privilege('service_role', 'public.renew_processing_lease(uuid,uuid,integer)', 'EXECUTE') as svc_ren
      `)).rows[0]
      expect(privs).toEqual({
        anon_acq: false,
        auth_acq: false,
        svc_acq: true,
        anon_ren: false,
        auth_ren: false,
        svc_ren: true,
      })
    } finally {
      await db.close()
    }
  })
})
