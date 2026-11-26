import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  chatErrorFromException,
  chatErrorFromResponse,
  chatFailureLogLine,
  classifyChatFailure,
  HostedChatError,
  pickSafeHeaders,
  scrubText,
} from './chatProviderError.mjs'

const hdrs = (o) => new Headers(o)

describe('classifyChatFailure', () => {
  it('429 limit_requests is a retryable rate limit', () => {
    expect(classifyChatFailure({ status: 429, code: 'limit_requests', type: 'limit_requests' })).toEqual({
      kind: 'rate_limited',
      retryable: true,
    })
  })

  it('429 that is really a quota/arrears problem is not retryable', () => {
    expect(classifyChatFailure({ status: 429, code: 'insufficient_quota' })).toEqual({
      kind: 'quota_or_forbidden',
      retryable: false,
    })
    expect(classifyChatFailure({ status: 429, code: 'Arrearage' }).kind).toBe('quota_or_forbidden')
    expect(classifyChatFailure({ status: 429, code: 'AllocationQuota.FreeTierOnly' })).toEqual({
      kind: 'quota_or_forbidden',
      retryable: false,
    })
  })

  it('401 is auth, 403 is permission/quota, neither is retryable', () => {
    expect(classifyChatFailure({ status: 401 })).toEqual({ kind: 'auth', retryable: false })
    expect(classifyChatFailure({ status: 403 })).toEqual({ kind: 'quota_or_forbidden', retryable: false })
  })

  it('404 or a model-not-found / retired code is model_not_found', () => {
    expect(classifyChatFailure({ status: 404 })).toEqual({ kind: 'model_not_found', retryable: false })
    expect(classifyChatFailure({ status: 400, code: 'model_not_found' }).kind).toBe('model_not_found')
    expect(classifyChatFailure({ status: 400, code: 'InvalidModel' }).kind).toBe('model_not_found')
    expect(classifyChatFailure({ status: 400, code: 'InvalidParameter' }).kind).toBe('bad_request')
    expect(classifyChatFailure({ status: 422, code: 'unprocessable' })).toEqual({ kind: 'bad_request', retryable: false })
  })

  it('5xx is a retryable server error', () => {
    expect(classifyChatFailure({ status: 500 })).toEqual({ kind: 'server_error', retryable: true })
    expect(classifyChatFailure({ status: 503 })).toEqual({ kind: 'server_error', retryable: true })
  })
})

describe('chatErrorFromResponse', () => {
  const body = JSON.stringify({
    error: {
      message: 'You have exceeded your current request limit.',
      type: 'limit_requests',
      param: null,
      code: 'limit_requests',
    },
  })

  it('keeps the legacy HOSTED_CHAT_FAILED message and adds kind, status, provider code, request id, model and region', () => {
    const e = chatErrorFromResponse({
      status: 429,
      rawBody: body,
      headers: hdrs({ 'x-request-id': 'req-abc-123', 'retry-after': '20' }),
      model: 'qwen-flash',
      region: 'cn',
      attempt: 'cn_china_key',
    })
    expect(e).toBeInstanceOf(HostedChatError)
    expect(e.message).toBe('HOSTED_CHAT_FAILED')
    expect(e.kind).toBe('rate_limited')
    expect(e.retryable).toBe(true)
    expect(e.status).toBe(429)
    expect(e.details).toMatchObject({
      status: 429,
      providerCode: 'limit_requests',
      providerType: 'limit_requests',
      requestId: 'req-abc-123',
      model: 'qwen-flash',
      region: 'cn',
      attempt: 'cn_china_key',
      headers: { 'x-request-id': 'req-abc-123', 'retry-after': '20' },
    })
  })

  it('reads request id from DashScope body or x-dashscope-request-id header', () => {
    const fromBody = chatErrorFromResponse({
      status: 400,
      rawBody: JSON.stringify({ code: 'InvalidParameter', message: 'bad', request_id: 'rid-9' }),
      headers: hdrs({}),
    })
    expect(fromBody.details.requestId).toBe('rid-9')
    expect(fromBody.kind).toBe('bad_request')

    const fromDashHdr = chatErrorFromResponse({
      status: 503,
      rawBody: '{}',
      headers: hdrs({ 'x-dashscope-request-id': 'dash-rid-42' }),
    })
    expect(fromDashHdr.details.requestId).toBe('dash-rid-42')
  })

  it('copies ONLY allow-listed headers (case-insensitive on plain objects); authorization, cookies and API keys never appear', () => {
    const e = chatErrorFromResponse({
      status: 401,
      rawBody: '{}',
      headers: {
        Authorization: 'Bearer sk-SECRETSECRETSECRET123',
        'Set-Cookie': 'session=abc',
        Cookie: 'sid=xyz',
        'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
        'X-Api-Key': 'sk-ANOTHERSECRET456',
        'X-Request-Id': 'r1',
        'X-Ratelimit-Remaining-Requests': '0',
      },
    })
    const line = chatFailureLogLine(e)
    expect(line).not.toMatch(/SECRET|session=abc|sid=xyz|dXNlcjpwYXNz|authorization|cookie|x-api-key/i)
    expect(e.details.headers).toEqual({ 'x-request-id': 'r1', 'x-ratelimit-remaining-requests': '0' })
  })

  it('adversarial redaction: scrubs API keys, JWTs, Bearer/Basic tokens, cookies, and hex secrets from BOTH body and allow-listed headers', () => {
    const jwt = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl'
    const hexSecret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4'
    const e = chatErrorFromResponse({
      status: 401,
      rawBody: JSON.stringify({
        error: {
          message: `Invalid key sk-proj-SECRETKEY123456. Bearer ${jwt} Basic dXNlcjpzZWNyZXQ= cookie=sess_999 token=${hexSecret}`,
          code: 'invalid_api_key',
        },
      }),
      headers: {
        'x-request-id': `Bearer sk-HEADERSECRET999999\r\nFAKE_LOG_LINE\x1b[31m`,
        'retry-after': `${jwt}`,
      },
    })
    const line = chatFailureLogLine(e)
    expect(line).not.toContain('sk-proj-SECRETKEY123456')
    expect(line).not.toContain('sk-HEADERSECRET999999')
    expect(line).not.toContain(jwt)
    expect(line).not.toContain('eyJhbGci')
    expect(line).not.toContain('dXNlcjpzZWNyZXQ')
    expect(line).not.toContain('sess_999')
    expect(line).not.toContain(hexSecret)
    expect(line).not.toContain('\r')
    expect(line).not.toContain('\n')
    expect(line).not.toContain('\x1b')
    expect(line).toContain('[redacted]')
    expect(e.kind).toBe('auth')
  })

  it('never carries the request: no messages, transcript, or user audio can be in details', () => {
    const e = chatErrorFromResponse({ status: 429, rawBody: body, headers: hdrs({}), model: 'qwen-flash', region: 'cn' })
    expect(Object.keys(e.details).sort()).toEqual(
      ['attempt', 'headers', 'kind', 'model', 'providerCode', 'providerMessage', 'providerType', 'region', 'requestId', 'retryable', 'status'].sort(),
    )
  })

  it('caps huge non-JSON/HTML provider bodies and prevents log flooding', () => {
    const e = chatErrorFromResponse({ status: 502, rawBody: `<html>${'x'.repeat(50000)}</html>`, headers: hdrs({}) })
    expect(chatFailureLogLine(e).length).toBeLessThan(700)
    expect(e.kind).toBe('server_error')
  })
})

describe('chatErrorFromException (no response)', () => {
  it('classifies AbortError/TimeoutError as timeout and reset/DNS as network; both retryable', () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    expect(chatErrorFromException(abort, { model: 'qwen-flash', region: 'cn' })).toMatchObject({
      kind: 'timeout',
      retryable: true,
    })
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
    const e = chatErrorFromException(reset, { model: 'qwen-flash', region: 'cn' })
    expect(e).toMatchObject({ kind: 'network', retryable: true })
    expect(e.message).toBe('HOSTED_CHAT_FAILED')
    expect(e.details.errorCode).toBe('ECONNRESET')
  })
})

describe('helpers and youmiHosted wiring contract', () => {
  it('scrubText strips CRLF/ANSI, caps length, and redacts secrets', () => {
    expect(scrubText('a'.repeat(500), 50).length).toBeLessThanOrEqual(51)
    expect(scrubText('token Bearer abcdefghijklmnopqrstuvwxyz')).toContain('[redacted]')
    expect(scrubText('line1\r\n\x1b[32mline2')).toBe('line1 line2')
  })

  it('pickSafeHeaders works with plain objects, Headers, and nullish inputs', () => {
    expect(pickSafeHeaders({ 'Retry-After': '5', Cookie: 'x', Authorization: 'Bearer sk-1234567890' })).toEqual({
      'retry-after': '5',
    })
    expect(pickSafeHeaders(null)).toEqual({})
  })

  it('youmiHosted.mjs wires safe diagnostics while preserving qwen-flash, retired model guard, max_tokens, and truncation handling', () => {
    const hostedSrc = readFileSync(new URL('./ai/hosted/youmiHosted.mjs', import.meta.url), 'utf8')
    expect(hostedSrc).toContain('chatErrorFromResponse')
    expect(hostedSrc).toContain('chatErrorFromException')
    expect(hostedSrc).toContain('chatFailureLogLine')
    expect(hostedSrc).toContain('assertSupportedQwenChatModel')
    expect(hostedSrc).toContain('resolveQwenChatModel()')
    expect(hostedSrc).toContain("finish_reason === 'length'")
    expect(hostedSrc).toContain("throw new Error('HOSTED_CHAT_TRUNCATED')")
    expect(hostedSrc).not.toContain("console.warn('[youmiHosted] dash chat', r.status, raw.slice(0, 200))")
  })
})
