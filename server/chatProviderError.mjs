/**
 * Safe diagnostics for a failed hosted chat (Qwen via DashScope) request.
 *
 * Goals: tell a rate limit from a permission/quota problem, an auth failure, a missing model and a
 * network failure; keep the provider's error code, request id and rate-limit headers; and never
 * log anything secret or user-authored.
 *
 *   - Response headers are copied through an ALLOW-LIST (never the raw header set), values are
 *     secret-scrubbed, control-char stripped, and length-capped.
 *   - Provider-controlled error strings and headers are treated as untrusted: Bearer/Basic tokens,
 *     JWTs, API keys, cookie/secret assignments, long hex tokens, ANSI escapes, and CRLF log
 *     injection payloads are scrubbed/stripped before logging.
 *   - The request payload (messages, transcript text, audio) is never part of `details`.
 *   - The thrown error keeps `message === 'HOSTED_CHAT_FAILED'`, so existing handlers and the
 *     user-facing generic wording do not change; the new fields are for logs and decisions.
 */

/** @typedef {'rate_limited'|'quota_or_forbidden'|'auth'|'model_not_found'|'bad_request'|'server_error'|'timeout'|'network'|'unknown'} ChatFailureKind */

const ALLOWED_HEADERS = [
  'x-request-id',
  'x-dashscope-request-id',
  'request-id',
  'retry-after',
  'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-reset-requests',
  'x-ratelimit-limit-tokens',
  'x-ratelimit-remaining-tokens',
  'x-ratelimit-reset-tokens',
]

const ANSI_ESCAPE = new RegExp('\\x1b\\[[0-9;?]*[ -/]*[@-~]', 'g')
const CONTROL_CHARS = new RegExp('[\\x00-\\x1f\\x7f]', 'g')

const SECRET_SHAPES = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{6,}/gi,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g, // JWT
  /\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{8,}/gi, // API-key shapes (incl. sk-proj-...)
  /\b(?:api[-_]?key|access[-_]?token|auth[-_]?token|session(?:[-_]?id)?|set-cookie|cookie|authorization|password|secret)\s*[:=]\s*[^\s,;'"}\]]+/gi,
  /\b[A-Fa-f0-9]{32,}\b/g, // long hex tokens
]

const SAFE_TOKEN = /[^A-Za-z0-9_.:/\-[\] ]/g

/** Strip ANSI/control chars, scrub secrets, and cap length. */
export function scrubText(value, max = 160) {
  let s = typeof value === 'string' ? value : value == null ? '' : String(value)
  s = s.replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, ' ')
  for (const re of SECRET_SHAPES) s = s.replace(re, '[redacted]')
  s = s.replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function token(value, max = 64) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  // Scrub secrets and control characters FIRST so adversarial headers/codes cannot smuggle secrets
  // or inject fake log lines via CRLF/ANSI sequences.
  const scrubbed = scrubText(String(value), max * 2)
  return scrubbed.replace(SAFE_TOKEN, '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function lookupHeaderCaseInsensitive(headers, targetLower) {
  if (typeof headers.get === 'function') {
    return headers.get(targetLower)
  }
  if (typeof headers === 'object') {
    if (targetLower in headers) return headers[targetLower]
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === targetLower) return v
    }
  }
  return undefined
}

/** Copy only allow-listed headers. Accepts a `Headers`, a Map-like with get(), or a plain object. */
export function pickSafeHeaders(headers) {
  /** @type {Record<string,string>} */
  const out = {}
  if (!headers) return out
  for (const name of ALLOWED_HEADERS) {
    let v
    try {
      v = lookupHeaderCaseInsensitive(headers, name)
    } catch {
      v = undefined
    }
    const clean = token(v)
    if (clean) out[name] = clean
  }
  return out
}

/** Provider error envelope: OpenAI-compatible `{error:{code,type,message}}` or DashScope `{code,message,request_id}`. */
function parseProviderError(rawBody) {
  let j = null
  try {
    j = JSON.parse(rawBody)
  } catch {
    return { code: '', type: '', message: scrubText(rawBody, 120), requestId: '' }
  }
  const e = j && typeof j === 'object' ? (j.error && typeof j.error === 'object' ? j.error : j) : {}
  return {
    code: token(e.code),
    type: token(e.type),
    message: scrubText(e.message, 160),
    requestId: token(j?.request_id ?? e.request_id),
  }
}

/**
 * @param {{ status?: number, code?: string, type?: string }} f
 * @returns {{ kind: ChatFailureKind, retryable: boolean }}
 */
export function classifyChatFailure({ status, code = '', type = '' }) {
  const c = `${code} ${type}`.toLowerCase()
  if (status === 401) return { kind: 'auth', retryable: false }
  if (status === 403) return { kind: 'quota_or_forbidden', retryable: false }
  if (status === 404 || /model[_.-]?not[_.-]?found|invalidmodel|model.*(not exist|not found|retired)/.test(c)) {
    return { kind: 'model_not_found', retryable: false }
  }
  if (status === 429) {
    // Quota/arrears surface as 429 too; they are not cured by waiting.
    if (/insufficient|arrear|allocationquota\.freetieronly|billing|balance|quota_exceeded/.test(c)) {
      return { kind: 'quota_or_forbidden', retryable: false }
    }
    return { kind: 'rate_limited', retryable: true }
  }
  if (status === 400 || status === 422) return { kind: 'bad_request', retryable: false }
  if (typeof status === 'number' && status >= 500) return { kind: 'server_error', retryable: true }
  return { kind: 'unknown', retryable: false }
}

export class HostedChatError extends Error {
  /**
   * @param {{ kind: ChatFailureKind, retryable: boolean, status?: number, details: Record<string, unknown> }} info
   */
  constructor(info) {
    super('HOSTED_CHAT_FAILED')
    this.name = 'HostedChatError'
    this.kind = info.kind
    this.retryable = info.retryable
    this.status = info.status
    this.details = info.details
  }
}

/**
 * Build the error for a non-2xx chat response.
 * @param {{ status: number, headers?: unknown, rawBody?: string, model?: string, region?: string, attempt?: string }} r
 */
export function chatErrorFromResponse(r) {
  const p = parseProviderError(typeof r.rawBody === 'string' ? r.rawBody.slice(0, 2000) : '')
  const cls = classifyChatFailure({ status: r.status, code: p.code, type: p.type })
  const safeHeaders = pickSafeHeaders(r.headers)
  return new HostedChatError({
    ...cls,
    status: r.status,
    details: {
      kind: cls.kind,
      retryable: cls.retryable,
      status: r.status,
      providerCode: p.code || undefined,
      providerType: p.type || undefined,
      providerMessage: p.message || undefined,
      requestId: p.requestId || safeHeaders['x-request-id'] || safeHeaders['x-dashscope-request-id'] || safeHeaders['request-id'] || undefined,
      headers: safeHeaders,
      model: token(r.model),
      region: token(r.region, 16),
      attempt: token(r.attempt, 32),
    },
  })
}

/** Build the error for a failure before any response (DNS, reset, abort/timeout). */
export function chatErrorFromException(err, ctx = {}) {
  const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : ''
  const timeout = name === 'AbortError' || name === 'TimeoutError'
  const kind = timeout ? 'timeout' : 'network'
  const rawCode = err && typeof err === 'object' && 'code' in err ? err.code : err?.cause?.code
  return new HostedChatError({
    kind,
    retryable: true,
    details: {
      kind,
      retryable: true,
      errorName: token(name, 40),
      errorCode: token(rawCode, 40) || undefined,
      model: token(ctx.model),
      region: token(ctx.region, 16),
      attempt: token(ctx.attempt, 32),
    },
  })
}

/** The single line written to the server log. Contains only whitelisted, scrubbed fields. */
export function chatFailureLogLine(err) {
  if (err instanceof HostedChatError) return JSON.stringify(err.details)
  return JSON.stringify({ kind: 'unknown', errorName: token(err?.name, 40) })
}
