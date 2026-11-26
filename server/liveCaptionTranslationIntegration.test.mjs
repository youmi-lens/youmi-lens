/**
 * End-to-end live caption + live translation compatibility contract tests through
 * the REAL `/api/live-realtime-ws` handler for BOTH:
 *   1. Deepgram Nova-3 (production default — real `createDeepgramStreamingSession` over mocked WS)
 *   2. DashScope Paraformer (real `createDashscopeStreamingSession` + real `liveSentenceCommitter` over mocked WS)
 * with live translation logically ENABLED (`YOUMI_LIVE_TRANSLATION_EXPERIMENT=enabled`).
 *
 * Verifies: `source_ids`, `draft_of`, `final_id`, `revision`, interim replacement, final ordering,
 * grouped translation, stop-time flushing (including trailing async finals after `stream_stop`),
 * and iPad wire backward compatibility.
 */
import http from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import RealWebSocket from 'ws'

const upstream = vi.hoisted(() => ({ sockets: [] }))
const translateText = vi.hoisted(() => vi.fn(async (text, target, source) => `[${source}→${target}] ${text}`))

vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal()
  const { EventEmitter: EE } = await import('node:events')
  class FakeUpstreamWs extends EE {
    static OPEN = 1
    readyState = 1
    sent = []
    constructor(url) {
      super()
      this.url = url
      upstream.sockets.push(this)
      queueMicrotask(() => this.emit('open'))
    }
    send(data) { this.sent.push(data) }
    ping() {}
    close() { this.readyState = 3; this.emit('close', 1000, Buffer.from('')) }
  }
  return {
    ...actual,
    // `liveRealtimeWs.mjs` uses `WebSocketServer` (real local server socket);
    // `deepgramStreamingAsr.mjs` and `dashscopeStreamingAsr.mjs` import `{ WebSocket }` for upstream connections.
    WebSocket: FakeUpstreamWs,
  }
})

vi.mock('./betaGate.mjs', () => ({
  verifyJwt: vi.fn(async () => ({ userId: 'user-12345678', email: 'u@example.com' })),
  getEffectiveQuota: vi.fn(async () => ({ plan_type: 'public_trial' })),
  checkLiveSessionAllowed: vi.fn(async () => ({ allowed: true, maxSessionMinutes: Infinity })),
  recordBetaUsage: vi.fn(async () => undefined),
  BETA_ERROR_CODES: { AUTH_REQUIRED: 'auth_required' },
  BETA_LIMIT_MESSAGE: 'limit',
}))
vi.mock('./watchLiveUsage.mjs', () => ({ createDeepgramLiveCostFinalizer: () => () => undefined }))
vi.mock('./ai/hosted/youmiHosted.mjs', () => ({
  translateText: (...args) => translateText(...args),
  hostedCapabilities: () => ({ translate: true }),
}))

process.env.DEEPGRAM_API_KEY = 'test-deepgram-key'
process.env.DASHSCOPE_API_KEY = 'test-dashscope-key'
process.env.YOUMI_LIVE_TRANSLATION_EXPERIMENT = 'enabled'
process.env.YOUMI_LIVE_PAUSE_COMMIT_MS = '120'
process.env.YOUMI_LIVE_PAUSE_HARD_COMMIT_MS = '360'

const { attachLiveRealtimeWs } = await import('./liveRealtimeWs.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let server
let port
const openClients = []

beforeAll(async () => {
  server = http.createServer()
  attachLiveRealtimeWs(server)
  await new Promise((r) => server.listen(0, r))
  port = server.address().port
})

afterAll(() => new Promise((r) => {
  openClients.forEach((w) => { try { w.terminate() } catch { /* ignore */ } })
  server.closeAllConnections?.()
  server.close(() => r())
}))

beforeEach(() => {
  upstream.sockets.length = 0
  translateText.mockClear()
  translateText.mockImplementation(async (text, target, source) => `[${source}→${target}] ${text}`)
})

async function openProviderStream(provider, languages = { sourceLanguage: 'en', translationLanguage: 'zh-Hans' }) {
  process.env.YOUMI_LIVE_ASR_EXPERIMENT = provider
  const ws = new RealWebSocket(`ws://127.0.0.1:${port}/api/live-realtime-ws`)
  const messages = []
  openClients.push(ws)
  ws.on('message', (d) => messages.push(JSON.parse(String(d))))
  await new Promise((r) => ws.on('open', r))
  ws.send(JSON.stringify({ type: 'stream_start', sampleRate: 16000, token: 'jwt', ...languages }))
  for (let i = 0; i < 100 && upstream.sockets.length === 0; i++) await sleep(10)
  const up = upstream.sockets.at(-1)
  expect(up).toBeTruthy()
  if (provider === 'dashscope') {
    await sleep(15)
    up.emit('message', JSON.stringify({ header: { event: 'task-started' } }))
  }
  for (let i = 0; i < 100 && !messages.some((m) => m.type === 'stream_ready'); i++) await sleep(10)
  expect(messages.some((m) => m.type === 'stream_ready')).toBe(true)
  return {
    ws,
    up,
    messages,
    of: (type) => messages.filter((m) => m.type === type),
    sendUp: (obj) => up.emit('message', JSON.stringify(obj)),
    stop: () => ws.send(JSON.stringify({ type: 'stream_stop' })),
    close: () => ws.close(),
  }
}

const dgResult = (transcript, isFinal = false, speechFinal = false) => ({
  type: 'Results',
  is_final: isFinal,
  speech_final: speechFinal,
  channel: { alternatives: [{ transcript }] },
})

const dashResult = (sentenceId, text, end = false) => ({
  header: { event: 'result-generated' },
  payload: { output: { sentence: { sentence_id: sentenceId, text, sentence_end: end, begin_time: 0 } } },
})

describe('Deepgram + Live Translation end-to-end compatibility', () => {
  it('aligns final_id / draft_of, groups multi-fragment finals into source_ids, and flushes trailing async CloseStream finals immediately on stream_stop', async () => {
    const s = await openProviderStream('deepgram')

    // Word-level interim -> draft translation linked via draft_of === final_id
    s.sendUp(dgResult('First we define', false))
    await sleep(220)
    const interim1 = s.of('stream_interim')[0]
    const draft1 = s.of('stream_translation').find((m) => !m.is_final)
    expect(interim1.final_id).toMatch(/:1$/)
    expect(draft1.draft_of).toBe(interim1.final_id)
    expect(draft1.translation_zh).toBe(draft1.translated_text)

    // Two disjoint Deepgram finals forming one sentence -> grouped into single source_ids
    s.sendUp(dgResult('First we define the problem', true, false))
    s.sendUp(dgResult('and solve the base case.', true, true))
    await sleep(120)

    const finals = s.of('stream_final')
    expect(finals.map((f) => f.text)).toEqual(['First we define the problem', 'and solve the base case.'])
    expect(finals[0].id).toBe(interim1.final_id)
    const finalTr = s.of('stream_translation').filter((m) => m.is_final)
    expect(finalTr).toHaveLength(1)
    expect(finalTr[0].source_ids).toEqual([finals[0].id, finals[1].id])
    expect(finalTr[0].id).toBe(finals[1].id)
    expect(finalTr[0].translation_zh).toBe('[English→Simplified Chinese] First we define the problem and solve the base case.')

    // Stop stream, THEN Deepgram emits a trailing unpunctuated CloseStream final asynchronously:
    // liveTranslationSession must flush it immediately (not wait 1000ms debounce!).
    s.stop()
    await sleep(30)
    expect(s.up.sent.some((f) => typeof f === 'string' && f.includes('CloseStream'))).toBe(true)
    s.sendUp(dgResult('trailing unpunctuated tail', true, true))
    await sleep(120)

    const allFinalTr = s.of('stream_translation').filter((m) => m.is_final)
    expect(allFinalTr).toHaveLength(2)
    expect(allFinalTr[1].source_ids).toEqual([s.of('stream_final')[2].id])
    expect(allFinalTr[1].source_text).toBe('trailing unpunctuated tail')
    s.close()
  })

  it('preserves legitimately repeated phrases across consecutive Deepgram chunks and ignores messages after client close/destroy', async () => {
    const s = await openProviderStream('deepgram')
    s.sendUp(dgResult('Yes.', true, true))
    s.sendUp(dgResult('Yes.', true, true))
    await sleep(120)
    expect(s.of('stream_final').map((f) => f.text)).toEqual(['Yes.', 'Yes.'])
    s.close()
    await sleep(50)
    const countAfterClose = s.of('stream_final').length
    s.sendUp(dgResult('Ghost after close.', true, true))
    await sleep(50)
    expect(s.of('stream_final')).toHaveLength(countAfterClose)
  })
})

describe('DashScope + liveSentenceCommitter + Live Translation end-to-end compatibility', () => {
  it('commits complete agreed sentences on pause, keeps tail interim final_id/draft_of aligned, groups source_ids, and flushes cleanly on stream_stop', async () => {
    const s = await openProviderStream('dashscope')

    // Cumulative DashScope interims with one complete sentence + unfinished tail
    s.sendUp(dashResult(1, 'Cells are small. Plant'))
    await sleep(30)
    s.sendUp(dashResult(1, 'Cells are small. Plants use'))
    // Wait past PAUSE_COMMIT_MS (120ms) so soft pause commits "Cells are small." and re-shows tail "Plants use"
    await sleep(200)

    const finalsAfterPause = s.of('stream_final')
    expect(finalsAfterPause.map((f) => f.text)).toEqual(['Cells are small.'])
    const tailInterim = s.of('stream_interim').at(-1)
    expect(tailInterim.text).toBe('Plants use')
    expect(tailInterim.final_id).toMatch(/:2$/) // points to the NEXT final id!

    // Final translation for sentence 1 covers exactly final #1 (with iPad legacy translation_zh)
    const tr1 = s.of('stream_translation').filter((m) => m.is_final)
    expect(tr1).toHaveLength(1)
    expect(tr1[0].source_ids).toEqual([finalsAfterPause[0].id])
    expect(tr1[0].id).toBe(finalsAfterPause[0].id)
    expect(tr1[0].translation_zh).toBe('[English→Simplified Chinese] Cells are small.')

    // User stops while tail "Plants use sunlight" is uncommitted -> stream_stop flushes once & translates immediately
    s.sendUp(dashResult(1, 'Cells are small. Plants use sunlight'))
    await sleep(30)
    s.stop()
    await sleep(120)

    const finalsAfterStop = s.of('stream_final')
    expect(finalsAfterStop.map((f) => f.text)).toEqual(['Cells are small.', 'Plants use sunlight'])
    expect(finalsAfterStop[1].id).toBe(tailInterim.final_id)

    // Trailing DashScope sentence_end adds ONLY genuinely new words ("and water.") and translates immediately
    s.sendUp(dashResult(1, 'Cells are small. Plants use sunlight and water.', true))
    await sleep(120)

    const allFinals = s.of('stream_final')
    expect(allFinals.map((f) => f.text)).toEqual(['Cells are small.', 'Plants use sunlight', 'and water.'])
    // Verify iPad legacy keys on every stream_final
    for (const f of allFinals) {
      expect(Object.keys(f).sort()).toEqual(['caption', 'id', 'text', 'transcript', 'type'])
    }
    const allFinalTr = s.of('stream_translation').filter((m) => m.is_final)
    expect(allFinalTr.map((t) => t.source_text)).toEqual(['Cells are small.', 'Plants use sunlight', 'and water.'])
    expect(allFinalTr.flatMap((t) => t.source_ids)).toEqual(allFinals.map((f) => f.id))
    s.close()
  })

  it('DashScope Chinese -> English omits legacy translation_zh and preserves suffix-collision sentences end to end', async () => {
    const s = await openProviderStream('dashscope', { sourceLanguage: 'zh-Hans', translationLanguage: 'en' })
    s.sendUp(dashResult(1, '今天我们讨论矩阵分解的基本概念。', true))
    s.sendUp(dashResult(2, '下一步看线性回归的基本概念。', true))
    await sleep(150)

    const finals = s.of('stream_final')
    expect(finals.map((f) => f.text)).toEqual(['今天我们讨论矩阵分解的基本概念。', '下一步看线性回归的基本概念。'])
    const tr = s.of('stream_translation').filter((m) => m.is_final)
    expect(tr).toHaveLength(2)
    expect('translation_zh' in tr[0]).toBe(false)
    expect(tr[0].translation_language).toBe('en')
    s.close()
  })
})
