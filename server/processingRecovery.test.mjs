import { describe, expect, it, vi } from 'vitest'

import {
  PROCESSING_RESUME_STAGES,
  acquireProcessingLease,
  determineProcessingResumeStage,
  executeProcessingRecovery,
  releaseProcessingLease,
  renewProcessingLease,
} from './processingRecovery.mjs'

const uploaded = {
  storage_path: 'user/recording.m4a',
  source_language: 'en',
  translation_language: 'zh-Hans',
}

class DeleteBuilder {
  constructor(db) { this.db = db; this.filters = [] }
  eq(key, value) { this.filters.push([key, value]); return this }
  then(resolve) {
    const recordingId = this.filters.find(([key]) => key === 'recording_id')?.[1]
    const row = this.db.rows.get(recordingId)
    if (row && this.filters.every(([key, value]) => row[key] === value)) this.db.rows.delete(recordingId)
    return Promise.resolve({ error: null }).then(resolve)
  }
}

class FakeLeaseDb {
  rows = new Map()
  dbNowMs = 1_000
  rpcCalls = []
  from(table) {
    expect(table).toBe('recording_processing_leases')
    return {
      delete: () => new DeleteBuilder(this),
    }
  }
  async rpc(name, params) {
    this.rpcCalls.push({ name, params })
    if (name === 'acquire_processing_lease') {
      const { p_recording_id, p_user_id, p_lease_token, p_ttl_ms } = params
      const existing = this.rows.get(p_recording_id)
      if (!existing) {
        const expiresAt = new Date(this.dbNowMs + p_ttl_ms).toISOString()
        this.rows.set(p_recording_id, {
          recording_id: p_recording_id,
          user_id: p_user_id,
          lease_token: p_lease_token,
          lease_expires_at: expiresAt,
        })
        return { data: { acquired: true, reclaimed: false, expires_at: expiresAt, reason: 'acquired' }, error: null }
      }
      if (Date.parse(existing.lease_expires_at) <= this.dbNowMs) {
        const expiresAt = new Date(this.dbNowMs + p_ttl_ms).toISOString()
        this.rows.set(p_recording_id, {
          recording_id: p_recording_id,
          user_id: p_user_id,
          lease_token: p_lease_token,
          lease_expires_at: expiresAt,
        })
        return { data: { acquired: true, reclaimed: true, expires_at: expiresAt, reason: 'reclaimed' }, error: null }
      }
      return { data: { acquired: false, reclaimed: false, reason: 'lease_active' }, error: null }
    }
    if (name === 'renew_processing_lease') {
      const { p_recording_id, p_lease_token, p_ttl_ms } = params
      const existing = this.rows.get(p_recording_id)
      if (!existing || existing.lease_token !== p_lease_token) {
        return { data: { renewed: false, reason: 'lease_lost' }, error: null }
      }
      if (Date.parse(existing.lease_expires_at) <= this.dbNowMs) {
        return { data: { renewed: false, reason: 'lease_expired' }, error: null }
      }
      const expiresAt = new Date(this.dbNowMs + p_ttl_ms).toISOString()
      this.rows.set(p_recording_id, { ...existing, lease_expires_at: expiresAt })
      return { data: { renewed: true, reason: 'renewed', expires_at: expiresAt }, error: null }
    }
    return { data: null, error: { code: '42883', message: `function ${name} does not exist` } }
  }
}

describe('processing recovery stage selection', () => {
  it('runs transcription then summary for uploaded audio with no transcript', async () => {
    const transcribe = vi.fn(async () => 'persisted transcript')
    const summarize = vi.fn(async () => {})
    const result = await executeProcessingRecovery({
      recording: uploaded,
      transcribeAndPersist: transcribe,
      summarizeAndPersist: summarize,
    })
    expect(result.stage).toBe(PROCESSING_RESUME_STAGES.TRANSCRIPTION_THEN_SUMMARY)
    expect(transcribe).toHaveBeenCalledOnce()
    expect(summarize).toHaveBeenCalledWith('persisted transcript')
  })

  it('uses a persisted transcript for summary-only recovery', async () => {
    const transcribe = vi.fn()
    const summarize = vi.fn(async () => {})
    const recording = {
      source_language: 'en',
      translation_language: 'zh-Hans',
      transcript: 'existing transcript',
      ai_status: 'failed',
    }
    const result = await executeProcessingRecovery({
      recording,
      transcribeAndPersist: transcribe,
      summarizeAndPersist: summarize,
    })
    expect(result.stage).toBe(PROCESSING_RESUME_STAGES.SUMMARY_ONLY)
    expect(transcribe).not.toHaveBeenCalled()
    expect(summarize).toHaveBeenCalledWith('existing transcript')
  })

  it('does no work when durable transcript and summary content are complete', async () => {
    const transcribe = vi.fn()
    const summarize = vi.fn()
    const result = await executeProcessingRecovery({
      recording: {
        ...uploaded,
        transcript: 'T',
        source_summary: 'S',
        translated_summary: 'Z',
        ai_status: 'failed',
      },
      transcribeAndPersist: transcribe,
      summarizeAndPersist: summarize,
    })
    expect(result).toEqual({ stage: PROCESSING_RESUME_STAGES.COMPLETE, completed: true })
    expect(transcribe).not.toHaveBeenCalled()
    expect(summarize).not.toHaveBeenCalled()
  })

  it('preserves a persisted transcript when summary fails, then retries summary only', async () => {
    const recording = { ...uploaded }
    await expect(executeProcessingRecovery({
      recording,
      transcribeAndPersist: async () => {
        recording.transcript = 'durable transcript'
        return recording.transcript
      },
      summarizeAndPersist: async () => { throw new Error('summary failed') },
    })).rejects.toThrow('summary failed')
    expect(recording.transcript).toBe('durable transcript')

    const transcribe = vi.fn()
    const summarize = vi.fn(async () => {})
    await executeProcessingRecovery({ recording, transcribeAndPersist: transcribe, summarizeAndPersist: summarize })
    expect(transcribe).not.toHaveBeenCalled()
    expect(summarize).toHaveBeenCalledOnce()
  })

  it('does not run summary or create a transcript when transcription fails', async () => {
    const summarize = vi.fn()
    await expect(executeProcessingRecovery({
      recording: uploaded,
      transcribeAndPersist: async () => { throw new Error('transcription failed') },
      summarizeAndPersist: summarize,
    })).rejects.toThrow('transcription failed')
    expect(summarize).not.toHaveBeenCalled()
    expect(determineProcessingResumeStage(uploaded)).toBe(PROCESSING_RESUME_STAGES.TRANSCRIPTION_THEN_SUMMARY)
  })

  it('is unrecoverable without uploaded audio or a transcript', () => {
    expect(determineProcessingResumeStage({ ai_status: 'failed' })).toBe(PROCESSING_RESUME_STAGES.UNRECOVERABLE)
  })
})

describe('durable processing lease (DB-clock RPC)', () => {
  it('allows only one concurrent claimant for a recording', async () => {
    const db = new FakeLeaseDb()
    const args = { recordingId: 'r1', userId: 'u1', ttlMs: 500 }
    const [a, b] = await Promise.all([
      acquireProcessingLease(db, { ...args, leaseToken: 'a' }),
      acquireProcessingLease(db, { ...args, leaseToken: 'b' }),
    ])
    expect([a.acquired, b.acquired].filter(Boolean)).toHaveLength(1)
  })

  it('reclaims an expired worker lease using DB clock and rejects reclaim before DB expiry regardless of worker clock', async () => {
    const db = new FakeLeaseDb()
    db.dbNowMs = 1_000
    await acquireProcessingLease(db, { recordingId: 'r1', userId: 'u1', leaseToken: 'old', ttlMs: 500 })
    // Even if a caller passes a skewed worker clock, RPC params carry zero worker timestamps
    db.dbNowMs = 1_499
    const early = await acquireProcessingLease(db, { recordingId: 'r1', userId: 'u1', leaseToken: 'early', ttlMs: 500 })
    expect(early.acquired).toBe(false)
    db.dbNowMs = 1_500
    const stale = await acquireProcessingLease(db, { recordingId: 'r1', userId: 'u1', leaseToken: 'new', ttlMs: 500 })
    expect(stale).toMatchObject({ acquired: true, reclaimed: true })
    for (const call of db.rpcCalls) {
      expect('nowMs' in call.params).toBe(false)
      expect('p_now' in call.params).toBe(false)
    }
  })

  it('renews and releases only the owning token and refuses renewal after DB expiry', async () => {
    const db = new FakeLeaseDb()
    db.dbNowMs = 1_000
    await acquireProcessingLease(db, { recordingId: 'r1', userId: 'u1', leaseToken: 'owner', ttlMs: 500 })
    db.dbNowMs = 1_200
    expect((await renewProcessingLease(db, { recordingId: 'r1', leaseToken: 'other', ttlMs: 500 })).renewed).toBe(false)
    expect((await renewProcessingLease(db, { recordingId: 'r1', leaseToken: 'owner', ttlMs: 500 })).renewed).toBe(true)
    // DB expiry is now 1_700; renewal at or after 1_700 must fail so an expired lease cannot revive itself.
    db.dbNowMs = 1_700
    expect((await renewProcessingLease(db, { recordingId: 'r1', leaseToken: 'owner', ttlMs: 500 })).renewed).toBe(false)
    db.dbNowMs = 2_000
    expect((await renewProcessingLease(db, { recordingId: 'r1', leaseToken: 'owner', ttlMs: 500 })).renewed).toBe(false)
    await releaseProcessingLease(db, { recordingId: 'r1', leaseToken: 'other' })
    expect(db.rows.has('r1')).toBe(true)
    await releaseProcessingLease(db, { recordingId: 'r1', leaseToken: 'owner' })
    expect(db.rows.has('r1')).toBe(false)
  })

  it('fails closed when lease RPC is missing, returns an error, or returns a malformed payload (no direct table fallback)', async () => {
    const missingRpcDb = { from: vi.fn(), rpc: async () => ({ data: null, error: { code: '42883', message: 'not found' } }) }
    await expect(acquireProcessingLease(missingRpcDb, { recordingId: 'r1', userId: 'u1', leaseToken: 'a' })).rejects.toMatchObject({ code: '42883' })
    await expect(renewProcessingLease(missingRpcDb, { recordingId: 'r1', leaseToken: 'a' })).rejects.toMatchObject({ code: '42883' })
    expect(missingRpcDb.from).not.toHaveBeenCalled()

    const noRpcMethodDb = { from: vi.fn() }
    await expect(acquireProcessingLease(noRpcMethodDb, { recordingId: 'r1', userId: 'u1', leaseToken: 'a' })).rejects.toThrow('LEASE_RPC_UNAVAILABLE')
    await expect(renewProcessingLease(noRpcMethodDb, { recordingId: 'r1', leaseToken: 'a' })).rejects.toThrow('LEASE_RPC_UNAVAILABLE')
    expect(noRpcMethodDb.from).not.toHaveBeenCalled()

    const badPayloadDb = { from: vi.fn(), rpc: async () => ({ data: { unexpected: true }, error: null }) }
    await expect(acquireProcessingLease(badPayloadDb, { recordingId: 'r1', userId: 'u1', leaseToken: 'a' })).rejects.toThrow('LEASE_RPC_BAD_RESPONSE')
    await expect(renewProcessingLease(badPayloadDb, { recordingId: 'r1', leaseToken: 'a' })).rejects.toThrow('LEASE_RPC_BAD_RESPONSE')
    expect(badPayloadDb.from).not.toHaveBeenCalled()
  })

  it('lets different recordings process independently', async () => {
    const db = new FakeLeaseDb()
    const [a, b] = await Promise.all([
      acquireProcessingLease(db, { recordingId: 'r1', userId: 'u1', leaseToken: 'a' }),
      acquireProcessingLease(db, { recordingId: 'r2', userId: 'u1', leaseToken: 'b' }),
    ])
    expect(a.acquired).toBe(true)
    expect(b.acquired).toBe(true)
  })
})
