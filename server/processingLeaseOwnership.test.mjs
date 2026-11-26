import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  FENCING_REJECTION_CODES,
  createFencedRecordingsDb,
  fencedUpdateRecording,
  isFencingRejectionError,
} from './processingRecovery.mjs'

const source = readFileSync(new URL('./processRecording.mjs', import.meta.url), 'utf8')
const job = source.slice(source.indexOf('async function runJob'))
const args = { recordingId: 'r1', userId: 'u1', leaseToken: 'A' }

const rpcDb = (impl) => ({
  rpc: vi.fn(impl),
  from: vi.fn(() => ({ select: () => 'SELECT', other: true })),
})

describe('fencedUpdateRecording fails closed', () => {
  it('succeeds only on an explicit { applied: true } response', async () => {
    const db = rpcDb(async () => ({ data: { applied: true, reason: 'applied', columns: ['ai_status'] }, error: null }))
    expect(await fencedUpdateRecording(db, { ...args, patch: { ai_status: 'done' } })).toMatchObject({
      applied: true,
      reason: 'applied',
      columns: ['ai_status'],
    })
    expect(db.rpc).toHaveBeenCalledWith('fenced_update_recording', {
      p_recording_id: 'r1',
      p_user_id: 'u1',
      p_lease_token: 'A',
      p_patch: { ai_status: 'done' },
    })
  })

  it('reports lease_lost and lease_expired distinctly', async () => {
    const lostDb = rpcDb(async () => ({ data: { applied: false, reason: 'lease_lost' }, error: null }))
    expect(await fencedUpdateRecording(lostDb, { ...args, patch: { ai_status: 'done' } })).toEqual({
      applied: false,
      reason: 'lease_lost',
    })
    const expiredDb = rpcDb(async () => ({ data: { applied: false, reason: 'lease_expired' }, error: null }))
    expect(await fencedUpdateRecording(expiredDb, { ...args, patch: { ai_status: 'done' } })).toEqual({
      applied: false,
      reason: 'lease_expired',
    })
  })

  it.each([
    ['missing RPC error (42883)', async () => ({ data: null, error: { code: '42883', message: 'function does not exist' } })],
    ['thrown network error', async () => { throw new Error('ECONNRESET') }],
    ['null data response', async () => ({ data: null, error: null })],
    ['malformed object response', async () => ({ data: { ok: true }, error: null })],
    ['truthy non-boolean applied', async () => ({ data: { applied: 'yes' }, error: null })],
    ['undefined result', async () => undefined],
  ])('%s fails closed with applied=false', async (_name, impl) => {
    const r = await fencedUpdateRecording(rpcDb(impl), { ...args, patch: { ai_status: 'done' } })
    expect(r.applied).toBe(false)
  })
})

describe('createFencedRecordingsDb', () => {
  const make = (impl) => {
    const raw = rpcDb(impl)
    const rejected = []
    const db = createFencedRecordingsDb(raw, {
      ...args,
      onRejected: (reason) => rejected.push(reason),
    })
    return { raw, db, rejected }
  }

  it('routes recordings updates through the RPC and returns { error: null } when applied', async () => {
    const { raw, db } = make(async () => ({ data: { applied: true, columns: ['ai_status'] }, error: null }))
    const res = await db.from('recordings').update({ ai_status: 'done' }).eq('id', 'r1').eq('user_id', 'u1')
    expect(res.error).toBeNull()
    expect(raw.rpc).toHaveBeenCalledTimes(1)
    expect(raw.from).not.toHaveBeenCalled()
  })

  it.each([
    ['lease_lost', FENCING_REJECTION_CODES.LEASE_LOST],
    ['lease_expired', FENCING_REJECTION_CODES.LEASE_EXPIRED],
  ])('%s is sticky: subsequent writes fail closed locally without another RPC', async (reason, expectedCode) => {
    const { raw, db, rejected } = make(async () => ({ data: { applied: false, reason }, error: null }))
    const first = await db.from('recordings').update({ ai_status: 'done' }).eq('id', 'r1').eq('user_id', 'u1')
    const second = await db.from('recordings').update({ ai_status: 'failed' }).eq('user_id', 'u1').eq('id', 'r1')
    expect(first.error.code).toBe(expectedCode)
    expect(second.error.code).toBe(expectedCode)
    expect(isFencingRejectionError(first.error)).toBe(true)
    expect(db.leaseLost).toBe(true)
    expect(db.leaseLostReason).toBe(reason)
    expect(raw.rpc).toHaveBeenCalledTimes(1)
    expect(rejected).toEqual([reason])
  })

  it('transient FENCE_UNAVAILABLE is not sticky and never falls back to a direct table write', async () => {
    let n = 0
    const { raw, db } = make(async () => (
      ++n === 1
        ? { data: null, error: { message: 'database unavailable' } }
        : { data: { applied: true, columns: ['ai_status'] }, error: null }
    ))
    const first = await db.from('recordings').update({ ai_status: 'summarizing' }).eq('id', 'r1').eq('user_id', 'u1')
    expect(first.error.code).toBe(FENCING_REJECTION_CODES.FENCE_UNAVAILABLE)
    expect(isFencingRejectionError(first.error)).toBe(true)
    expect(db.leaseLost).toBe(false)
    const second = await db.from('recordings').update({ ai_status: 'done' }).eq('id', 'r1').eq('user_id', 'u1')
    expect(second.error).toBeNull()
    expect(raw.from).not.toHaveBeenCalled()
  })

  it('rejects mismatched filters, inserts, and deletes on recordings', async () => {
    const { db } = make(async () => ({ data: { applied: true }, error: null }))
    await expect(db.from('recordings').update({}).eq('id', 'other').eq('user_id', 'u1')).rejects.toThrow()
    await expect(db.from('recordings').update({}).eq('id', 'r1')).rejects.toThrow()
    expect(() => db.from('recordings').insert({})).toThrow()
    expect(() => db.from('recordings').delete()).toThrow()
  })

  it('passes through reads and non-recordings tables unchanged', () => {
    const { raw, db } = make(async () => ({}))
    expect(db.from('recordings').select('id')).toBe('SELECT')
    expect(db.from('recording_processing_leases').other).toBe(true)
    expect(raw.from).toHaveBeenCalledWith('recording_processing_leases')
  })
})

describe('processRecording.mjs atomic fencing wiring', () => {
  it('wraps rawDb into createFencedRecordingsDb at runJob entry and never references rawDb afterward', () => {
    expect(job).toContain('dbSb: rawDb')
    const wrapMarker = 'const dbSb = createFencedRecordingsDb(rawDb'
    const wrapIdx = job.indexOf(wrapMarker)
    expect(wrapIdx).toBeGreaterThan(0)
    expect(job.indexOf('rawDb', wrapIdx + wrapMarker.length)).toBe(-1)
  })

  it('fences post-claim enqueue before returning 202 and before runJob', () => {
    const leaseIdx = source.indexOf('acquireProcessingLease(dbSb')
    const enqueueIdx = source.indexOf('await fencedUpdateRecording(dbSb')
    const acceptedIdx = source.indexOf('processingAcceptedStatus(resumeStage)')
    expect(leaseIdx).toBeGreaterThan(0)
    expect(enqueueIdx).toBeGreaterThan(leaseIdx)
    expect(enqueueIdx).toBeLessThan(acceptedIdx)
  })

  it('marks the fenced handle lost when heartbeat renewal fails', () => {
    expect(job).toMatch(/if \(!renewed\) \{\s*dbSb\.markLost\('lease_lost'\)/)
  })

  it('never converts fencing rejections into markFailed writes', () => {
    expect(job).toContain('if (isFencingRejectionError(error)) return')
    expect(job).toContain('if (!isFencingRejectionError(stErr))')
    expect(job).toContain('if (!isFencingRejectionError(txErr))')
    expect(job).toContain('if (!isFencingRejectionError(summarizingStatusErr))')
    expect(job).toContain('if (!isFencingRejectionError(doneErr))')
  })

  it('rejects empty effective mutations and surfaces missing_required_columns and skipped_optional explicitly', async () => {
    const emptyApplied = rpcDb(async () => ({ data: { applied: true, reason: 'applied', columns: [] }, error: null }))
    expect(await fencedUpdateRecording(emptyApplied, { ...args, patch: { transcript_raw: 'x' } })).toEqual({
      applied: false,
      reason: 'rpc_empty_mutation',
    })

    const missingReq = rpcDb(async () => ({
      data: { applied: false, reason: 'missing_required_columns', missing_required: ['source_summary'] },
      error: null,
    }))
    expect(await fencedUpdateRecording(missingReq, { ...args, patch: { source_summary: 'S', ai_status: 'done' } })).toEqual({
      applied: false,
      reason: 'missing_required_columns',
      missingRequired: ['source_summary'],
    })

    const skippedOpt = rpcDb(async () => ({
      data: { applied: true, reason: 'applied', columns: ['transcript', 'ai_status'], skipped_optional: ['transcript_raw'] },
      error: null,
    }))
    expect(await fencedUpdateRecording(skippedOpt, { ...args, patch: { transcript: 'T', transcript_raw: 'R', ai_status: 'transcript_ready' } })).toEqual({
      applied: true,
      reason: 'applied',
      columns: ['transcript', 'ai_status'],
      skippedOptional: ['transcript_raw'],
    })
  })

  it('has ZERO unfenced recordings updates outside runJob (even complete status healing is lease-fenced)', () => {
    const runJobIdx = source.indexOf('async function runJob')
    const directOutsideRunJob = [...source.matchAll(/\.from\('recordings'\)\s*\n?\s*\.update\(/g)]
      .map((m) => m.index)
      .filter((idx) => idx < runJobIdx)
    // ONLY the two helper functions called exclusively with the fenced dbSb inside runJob:
    // 1. tryOptionalV1PipelineExtras
    // 2. persistTranslatedTranscript
    expect(directOutsideRunJob).toHaveLength(2)
  })
})
