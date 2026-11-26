/**
 * End-to-end through createDashscopeStreamingSession with a mocked DashScope WebSocket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ sockets: [] }))

vi.mock('ws', async () => {
  const { EventEmitter: EE } = await import('node:events')
  class FakeWebSocket extends EE {
    static OPEN = 1
    readyState = 1
    sent = []
    constructor() {
      super()
      h.sockets.push(this)
      queueMicrotask(() => this.emit('open'))
    }
    send(data) { this.sent.push(data) }
    ping() {}
    close() { this.readyState = 3; this.emit('close', 1000, Buffer.from('')) }
  }
  return { WebSocket: FakeWebSocket }
})

import { createDashscopeStreamingSession } from './dashscopeStreamingAsr.mjs'

const result = (sentenceId, text, end = false) => ({
  header: { event: 'result-generated' },
  payload: { output: { sentence: { sentence_id: sentenceId, text, sentence_end: end, begin_time: 0 } } },
})

function start() {
  const ui = { gray: '', finals: [], interims: [], order: [] }
  const session = createDashscopeStreamingSession('test-key', {
    sampleRate: 48000,
    onReady: () => {},
    onInterim: (t) => { ui.gray = t; ui.interims.push(t); ui.order.push(`i:${t}`) },
    onFinal: (t) => { ui.finals.push(t); ui.gray = ''; ui.order.push(`f:${t}`) },
    onError: (e) => { throw e },
  })
  const ws = h.sockets.at(-1)
  return { ui, session, ws, say: (m) => ws.emit('message', JSON.stringify(m)) }
}

beforeEach(() => {
  vi.useFakeTimers()
  h.sockets.length = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

async function ready(ctx) {
  await vi.advanceTimersByTimeAsync(0)
  ctx.say({ header: { event: 'task-started' } })
}

describe('DashScope streaming adapter with liveSentenceCommitter', () => {
  it('English cumulative capture: pause_commit, corrected sentence_end, Stop flush, stale late echoes', async () => {
    const c = start(); await ready(c)
    const hyps = [
      'Go', 'Go go more', 'Go go more to everyone', 'Go go more to everyone. Today we',
      'Go good morning to everyone. Today we will study',
      'Go good morning everyone today. We will study photosynthesis plant.',
      'Go good morning everyone today. We will study photosynthesis, plants through sunlight and urban',
      'Go good morning everyone today. We will study photosynthesis, plants through sunlight water and carbon dioxide to make glucose and oxygen. The final w',
    ]
    for (const t of hyps) {
      c.say(result(1, t))
      await vi.advanceTimersByTimeAsync(600)
    }
    c.say(result(1, 'Good morning, everyone. Today we will study photosynthesis plants through sunlight, water and carbon dioxide to make glucose and oxygen.', true))
    c.say(result(2, 'The final word of this clipis'))
    await vi.advanceTimersByTimeAsync(600)
    c.say(result(2, 'The final word of this clipis pineapple.', true))
    c.session.finish()
    // Trailing stale echo + duplicate end after finish-task
    c.say(result(1, 'Go good morning everyone today. We will study photosynthesis, plants through sunlight and urban'))
    c.say(result(2, 'The final word of this clipis pineapple.', true))
    await vi.advanceTimersByTimeAsync(5000)

    const persisted = c.ui.finals.join(' ')
    expect((persisted.match(/photosynthesis/gi) || []).length).toBe(1)
    expect(persisted.endsWith('pineapple.')).toBe(true)
    expect(c.ui.gray).toBe('')
  })

  it('preserves legitimately repeated short user utterances across distinct sentences within 2 seconds', async () => {
    const c = start(); await ready(c)
    c.say(result(1, 'Yes.', true))
    await vi.advanceTimersByTimeAsync(400)
    c.say(result(2, 'Yes.', true))
    await vi.advanceTimersByTimeAsync(400)
    c.say(result(3, 'Next slide.', true))
    await vi.advanceTimersByTimeAsync(400)
    c.say(result(4, 'Next slide.', true))
    expect(c.ui.finals).toEqual(['Yes.', 'Yes.', 'Next slide.', 'Next slide.'])
  })

  it('Chinese capture: 西瓜 survives without duplication', async () => {
    const c = start(); await ready(c)
    for (const t of ['质量越大需要的日期越大', '质量越大需要的日期越大。手段录音', '质量越大需要的日期越大。手段录音。这最后一个词是']) {
      c.say(result(5, t))
      await vi.advanceTimersByTimeAsync(600)
    }
    c.say(result(5, '质量越大需要的日期越大。手段录音。这最后一个词是西瓜'))
    c.say(result(5, '质量越大需要的日期越大。手段录音。这最后一个词是西瓜。', true))
    c.session.finish()
    await vi.advanceTimersByTimeAsync(5000)
    expect(c.ui.finals).toEqual(['质量越大需要的日期越大。', '手段录音。这最后一个词是西瓜。'])
  })

  it('Start -> Pause -> Resume -> Stop keeps both halves once', async () => {
    const c = start(); await ready(c)
    c.say(result(1, 'Today we will study'))
    c.say(result(1, 'Today we will study photosynthesis'))
    await vi.advanceTimersByTimeAsync(2000)
    c.say(result(2, 'Plants use sunlight'))
    c.say(result(2, 'Plants use sunlight, water and carbon dioxide.', true))
    c.session.finish()
    await vi.advanceTimersByTimeAsync(5000)
    expect(c.ui.finals).toEqual(['Today we will study photosynthesis', 'Plants use sunlight, water and carbon dioxide.'])
  })

  it('delivers nothing after destroy()', async () => {
    const c = start(); await ready(c)
    c.say(result(1, 'Some words are being spoken now'))
    c.session.destroy()
    const before = c.ui.order.length
    c.say(result(1, 'Some words are being spoken now.', true))
    await vi.advanceTimersByTimeAsync(5000)
    expect(c.ui.order.length).toBe(before)
  })
})
