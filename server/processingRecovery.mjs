import { randomUUID } from 'node:crypto'

export const PROCESSING_RESUME_STAGES = Object.freeze({
  COMPLETE: 'complete',
  SUMMARY_ONLY: 'summary_only',
  TRANSCRIPTION_THEN_SUMMARY: 'transcription_then_summary',
  UNRECOVERABLE: 'unrecoverable',
})

const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function summaryForLanguage(recording, language) {
  if (language === 'en') return recording.summary_en
  if (language === 'zh-Hans') return recording.summary_zh
  return null
}

/**
 * Durable content, not a transient ai_status, determines the next stage.
 * A persisted canonical transcript is authoritative: recovery never sends the
 * audio through transcription again unless that transcript is absent.
 *
 * The one exception is `ai_status === 'done'` specifically (checked first,
 * below) — unlike every other ai_status value (queued/transcribing/
 * summarizing/failed), 'done' is never written speculatively or mid-flight
 * anywhere in this codebase; it is only ever set atomically together with a
 * genuinely complete result. That includes a DashScope
 * SUCCESS_WITH_NO_VALID_FRAGMENT recording (transcription completed, found
 * no speech), which legitimately has an EMPTY transcript. Without this
 * check, the content-based logic below would misread that empty transcript
 * as "never transcribed" and resubmit the same audio to the provider on
 * every future resume/retry.
 */
export function determineProcessingResumeStage(recording) {
  const row = recording ?? {}
  if (row.ai_status === 'done') return PROCESSING_RESUME_STAGES.COMPLETE
  const sourceLanguage = row.source_language || 'en'
  const translationLanguage = row.translation_language || 'zh-Hans'
  const translationRequired = sourceLanguage !== translationLanguage
  const transcriptReady = nonEmpty(row.transcript)
  const sourceSummary = nonEmpty(row.source_summary)
    ? row.source_summary
    : summaryForLanguage(row, sourceLanguage)
  const translatedSummary = nonEmpty(row.translated_summary)
    ? row.translated_summary
    : summaryForLanguage(row, translationLanguage)
  const summaryReady = nonEmpty(sourceSummary)
    && (!translationRequired || nonEmpty(translatedSummary))

  if (transcriptReady && summaryReady) return PROCESSING_RESUME_STAGES.COMPLETE
  if (transcriptReady) return PROCESSING_RESUME_STAGES.SUMMARY_ONLY
  if (nonEmpty(row.storage_path)) return PROCESSING_RESUME_STAGES.TRANSCRIPTION_THEN_SUMMARY
  return PROCESSING_RESUME_STAGES.UNRECOVERABLE
}

/** Execute only the stages selected from durable state. */
export async function executeProcessingRecovery({
  recording,
  transcribeAndPersist,
  summarizeAndPersist,
}) {
  const stage = determineProcessingResumeStage(recording)
  if (stage === PROCESSING_RESUME_STAGES.COMPLETE) return { stage, completed: true }
  if (stage === PROCESSING_RESUME_STAGES.UNRECOVERABLE) return { stage, completed: false }

  let transcript = recording.transcript?.trim() || ''
  if (stage === PROCESSING_RESUME_STAGES.TRANSCRIPTION_THEN_SUMMARY) {
    transcript = await transcribeAndPersist()
  }
  await summarizeAndPersist(transcript)
  return { stage, completed: true }
}

export function newProcessingLeaseToken() {
  return randomUUID()
}

/**
 * Atomically claim or reclaim an expired processing lease via PostgreSQL RPC
 * `public.acquire_processing_lease`. Expiry is evaluated and generated strictly
 * by PostgreSQL `clock_timestamp()` — worker-local clocks never authorize
 * acquisition or takeover.
 *
 * FAIL CLOSED: any RPC/DB error, missing function, or malformed response throws
 * rather than falling back to unsafe direct table updates.
 */
export async function acquireProcessingLease(db, {
  recordingId,
  userId,
  leaseToken,
  ttlMs = DEFAULT_LEASE_TTL_MS,
}) {
  if (!db || typeof db.rpc !== 'function') {
    throw new Error('LEASE_RPC_UNAVAILABLE: db.rpc is required for acquire_processing_lease')
  }
  const { data, error } = await db.rpc('acquire_processing_lease', {
    p_recording_id: recordingId,
    p_user_id: userId,
    p_lease_token: leaseToken,
    p_ttl_ms: ttlMs,
  })
  if (error) throw error
  if (!data || typeof data !== 'object' || typeof data.acquired !== 'boolean') {
    throw new Error('LEASE_RPC_BAD_RESPONSE: acquire_processing_lease returned malformed payload')
  }
  return {
    acquired: data.acquired,
    expiresAt: typeof data.expires_at === 'string' ? data.expires_at : null,
    reclaimed: Boolean(data.reclaimed),
    reason: typeof data.reason === 'string' ? data.reason : (data.acquired ? 'acquired' : 'lease_active'),
  }
}

/**
 * Atomically renew an active processing lease via PostgreSQL RPC
 * `public.renew_processing_lease`. Locks the lease row (FOR NO KEY UPDATE) and
 * checks token + live PostgreSQL `clock_timestamp()` so a behind-clock worker
 * or a lock-delayed renewal can never revive an expired lease.
 *
 * FAIL CLOSED: any RPC/DB error, missing function, or malformed response throws
 * rather than falling back to unsafe direct table updates.
 */
export async function renewProcessingLease(db, {
  recordingId,
  leaseToken,
  ttlMs = DEFAULT_LEASE_TTL_MS,
}) {
  if (!db || typeof db.rpc !== 'function') {
    throw new Error('LEASE_RPC_UNAVAILABLE: db.rpc is required for renew_processing_lease')
  }
  const { data, error } = await db.rpc('renew_processing_lease', {
    p_recording_id: recordingId,
    p_lease_token: leaseToken,
    p_ttl_ms: ttlMs,
  })
  if (error) throw error
  if (!data || typeof data !== 'object' || typeof data.renewed !== 'boolean') {
    throw new Error('LEASE_RPC_BAD_RESPONSE: renew_processing_lease returned malformed payload')
  }
  return {
    renewed: data.renewed,
    expiresAt: typeof data.expires_at === 'string' ? data.expires_at : null,
    reason: typeof data.reason === 'string' ? data.reason : (data.renewed ? 'renewed' : 'lease_lost'),
  }
}

export async function releaseProcessingLease(db, { recordingId, leaseToken }) {
  const { error } = await db
    .from('recording_processing_leases')
    .delete()
    .eq('recording_id', recordingId)
    .eq('lease_token', leaseToken)
  if (error) throw error
}

export function processingAcceptedStatus(stage) {
  if (stage === PROCESSING_RESUME_STAGES.SUMMARY_ONLY) return 'resumed_from_summary'
  if (stage === PROCESSING_RESUME_STAGES.TRANSCRIPTION_THEN_SUMMARY) return 'resumed_from_transcription'
  if (stage === PROCESSING_RESUME_STAGES.COMPLETE) return 'already_complete'
  return 'unrecoverable'
}

export const PROCESSING_LEASE_TTL_MS = DEFAULT_LEASE_TTL_MS

export const FENCING_REJECTION_CODES = Object.freeze({
  LEASE_LOST: 'LEASE_LOST',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  FENCE_UNAVAILABLE: 'FENCE_UNAVAILABLE',
})

const FENCING_REJECTION_SET = new Set(Object.values(FENCING_REJECTION_CODES))

export function isFencingRejectionError(error) {
  return Boolean(error && typeof error === 'object' && FENCING_REJECTION_SET.has(error.code))
}

function rejectionCodeForReason(reason) {
  if (reason === 'lease_lost') return FENCING_REJECTION_CODES.LEASE_LOST
  if (reason === 'lease_expired') return FENCING_REJECTION_CODES.LEASE_EXPIRED
  if (reason === 'missing_required_columns') return 'MISSING_REQUIRED_COLUMNS'
  if (reason === 'no_writable_columns') return 'NO_WRITABLE_COLUMNS'
  return FENCING_REJECTION_CODES.FENCE_UNAVAILABLE
}

/**
 * Atomic fenced write via public.fenced_update_recording: verifies non-expired
 * lease ownership (DB clock_timestamp(), FOR NO KEY UPDATE) and updates
 * public.recordings in ONE PostgreSQL transaction.
 *
 * FAIL CLOSED: anything other than an explicit `{ applied: true }` — an RPC error,
 * missing function, missing required column, empty effective mutation, thrown
 * network error, or malformed response — returns `{ applied: false, ... }`.
 * No unfenced fallback is ever attempted.
 *
 * @returns {Promise<{applied: boolean, reason: string, columns?: string[], skippedOptional?: string[], missingRequired?: string[], error?: unknown}>}
 */
export async function fencedUpdateRecording(db, { recordingId, userId, leaseToken, patch }) {
  let res
  try {
    res = await db.rpc('fenced_update_recording', {
      p_recording_id: recordingId,
      p_user_id: userId,
      p_lease_token: leaseToken,
      p_patch: patch,
    })
  } catch (error) {
    return { applied: false, reason: 'rpc_unavailable', error }
  }
  if (!res || res.error) return { applied: false, reason: 'rpc_error', error: res?.error }
  const d = res.data
  if (!d || typeof d !== 'object' || typeof d.applied !== 'boolean') {
    return { applied: false, reason: 'rpc_bad_response' }
  }
  if (!d.applied) {
    const out = { applied: false, reason: typeof d.reason === 'string' ? d.reason : 'not_applied' }
    if (Array.isArray(d.missing_required)) out.missingRequired = d.missing_required
    if (Array.isArray(d.skipped_optional)) out.skippedOptional = d.skipped_optional
    return out
  }
  const columns = Array.isArray(d.columns) ? d.columns : []
  if (columns.length === 0) {
    return { applied: false, reason: 'rpc_empty_mutation' }
  }
  return {
    applied: true,
    reason: 'applied',
    columns,
    skippedOptional: Array.isArray(d.skipped_optional) ? d.skipped_optional : [],
  }
}

/**
 * Scoped DB handle for a single processing job. Every `recordings` mutation is
 * forced through `fencedUpdateRecording` with this job's `(recordingId, userId, leaseToken)`.
 *
 * - `lease_lost` and `lease_expired` are sticky: once ownership is lost or expired,
 *   subsequent writes fail closed immediately without another RPC round trip.
 * - `FENCE_UNAVAILABLE` (transient outage / missing RPC) fails closed without marking
 *   the lease permanently lost and never falls back to a direct table write.
 * - Only `.update(patch).eq('id', recordingId).eq('user_id', userId)` is permitted on
 *   `recordings`; inserts, deletes, or mismatched filters throw so no unfenced write
 *   can slip through.
 */
export function createFencedRecordingsDb(db, { recordingId, userId, leaseToken, onRejected = () => {}, onSkippedOptional = () => {} }) {
  let lostReason = null
  const makeError = (reason, extra = {}) => ({
    error: {
      message: `PROCESSING_WRITE_REJECTED:${reason}`,
      code: rejectionCodeForReason(reason),
      reason,
      ...extra,
    },
  })
  const recordings = () => ({
    select: (...args) => db.from('recordings').select(...args),
    insert: () => { throw new Error('processing jobs may not insert recordings') },
    delete: () => { throw new Error('processing jobs may not delete recordings') },
    update(patch) {
      const filters = {}
      const builder = {
        eq(column, value) {
          filters[column] = value
          return builder
        },
        then(resolve, reject_) {
          const run = async () => {
            if (filters.id !== recordingId || filters.user_id !== userId || Object.keys(filters).length !== 2) {
              throw new Error("fenced recordings update must target exactly this job's recording and user")
            }
            if (lostReason) return makeError(lostReason)
            const r = await fencedUpdateRecording(db, { recordingId, userId, leaseToken, patch })
            if (r.applied) {
              if (r.skippedOptional?.length) onSkippedOptional(r.skippedOptional, Object.keys(patch ?? {}))
              return { error: null, skippedOptional: r.skippedOptional ?? [] }
            }
            if (r.reason === 'lease_lost' || r.reason === 'lease_expired') {
              lostReason = r.reason
            }
            onRejected(r.reason, Object.keys(patch ?? {}), r)
            return makeError(r.reason, {
              ...(r.missingRequired ? { missingRequired: r.missingRequired } : {}),
              ...(r.skippedOptional ? { skippedOptional: r.skippedOptional } : {}),
            })
          }
          return run().then(resolve, reject_)
        },
      }
      return builder
    },
  })
  return {
    from: (table) => (table === 'recordings' ? recordings() : db.from(table)),
    storage: db.storage,
    rpc: (...args) => db.rpc(...args),
    markLost: (reason = 'lease_lost') => {
      if (!lostReason) lostReason = reason
    },
    get leaseLost() { return Boolean(lostReason) },
    get leaseLostReason() { return lostReason },
  }
}
