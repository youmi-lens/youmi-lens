import { describe, expect, it } from 'vitest'
import { agreedPrefix, createSentenceCommitter, remainderAfter, stablePrefix } from './liveSentenceCommitter.mjs'

function session() {
  const c = createSentenceCommitter()
  const finals = []
  let shownInterim = ''
  const apply = (a) => {
    for (const f of a.finals) finals.push(f.text)
    if (a.finals.length) shownInterim = ''
    if (a.interim !== null) shownInterim = a.interim
  }
  return {
    interim: (id, t) => apply(c.interim(id, t)),
    end: (id, t) => apply(c.sentenceEnd(id, t)),
    soft: () => apply(c.pause(false)),
    hard: () => apply(c.pause(true)),
    flush: () => apply(c.flush()),
    close: () => c.close(),
    get finals() { return finals },
    get transcript() { return finals.join(' ') },
    get shownInterim() { return shownInterim },
    c,
  }
}

describe('remainderAfter — core semantics & adversarial data-loss guards', () => {
  it('returns the whole text when nothing is committed', () => {
    expect(remainderAfter('', 'Hello there')).toMatchObject({ delta: 'Hello there', mode: 'fresh' })
  })

  it('returns only the growth when the hypothesis extends what was committed', () => {
    expect(
      remainderAfter('Go good morning to everyone.', 'Go good morning to everyone. Today we will study').delta,
    ).toBe('Today we will study')
  })

  it('handles very short committed text', () => {
    expect(remainderAfter('Hi', 'Hi there everyone').delta).toBe('there everyone')
    expect(remainderAfter('好的', '好的，我们开始').delta).toBe('我们开始')
  })

  it('ignores case and punctuation differences in the committed part', () => {
    expect(remainderAfter('good morning everyone', 'Good morning, everyone. Today we').delta).toBe('Today we')
  })

  it('drops text that is already fully committed', () => {
    expect(remainderAfter('Good morning everyone', 'Good morning, everyone.').delta).toBe('')
  })

  it('DEFECT FIX: 4-character English suffix collisions ("tion", "ment", "ness") NEVER cause false covered drops', () => {
    const r1 = remainderAfter('We study attention and transformation.', 'Now consider revolution')
    expect(r1.mode).toBe('unaligned')
    expect(r1.delta).toBe('Now consider revolution')

    const r2 = remainderAfter('Go to the station', 'Let us start the presentation')
    expect(r2.mode).toBe('unaligned')
    expect(r2.delta).toBe('Let us start the presentation')

    const r3 = remainderAfter('This station', 'The explanation of photosynthesis is fascinating')
    expect(r3.mode).toBe('unaligned')
    expect(r3.delta).toBe('The explanation of photosynthesis is fascinating')
  })

  it('DEFECT FIX: 4-character Chinese suffix collisions NEVER silently drop unrelated new speech', () => {
    const r = remainderAfter('今天我们讨论矩阵分解的基本概念。', '下一步看线性回归的基本概念')
    expect(r.mode).not.toBe('covered')
    expect(r.delta).toContain('线性回归')
  })

  it('DEFECT FIX: legitimately repeated words after minor earlier revision are NOT swallowed by greedy lastIndexOf', () => {
    const r1 = remainderAfter(
      'We need more energy',
      'Now we need more energy, more energy, more energy!',
    )
    expect(r1.mode).toBe('aligned')
    expect(r1.delta).toBe('more energy, more energy!')

    const r2 = remainderAfter(
      'The cell divides into two cells.',
      'The cell divides to two cells. Now look at the cell',
    )
    expect(r2.mode).toBe('aligned')
    expect(r2.delta).toBe('Now look at the cell')
  })

  it('aligns on the tail when ASR corrected earlier words in the committed prefix', () => {
    const r = remainderAfter('Go go more to everyone', 'Go good morning to everyone. Today we will study')
    expect(r).toMatchObject({ delta: 'Today we will study', mode: 'aligned' })
  })

  it('anchors on words before a revised trailing word ("study for" -> "study photosynthesis")', () => {
    const r = remainderAfter(
      '有good morning to the day。We will study for',
      '有good morning to everyone the。Day we will study photosynthesis, plants use sunlight water and carbon dioxide to main glucose and oxygen.',
    )
    expect(r.mode).toBe('aligned')
    expect(r.delta).toBe('photosynthesis, plants use sunlight water and carbon dioxide to main glucose and oxygen.')
  })

  it('works for Chinese without spaces', () => {
    expect(remainderAfter('同学们好，今天我们学习牛顿', '同学们好，今天我们学习牛顿第二定律。').delta).toBe('第二定律。')
  })

  it('never silently drops speech on a major unrelated ASR revision (emits unaligned)', () => {
    const r = remainderAfter('alpha bravo charlie delta', 'quantum mechanics explains discrete energy levels')
    expect(r.mode).toBe('unaligned')
    expect(r.delta).toBe('quantum mechanics explains discrete energy levels')
  })

  it('detects a genuine early-cut covered prefix and reports carry accurately', () => {
    const r = remainderAfter('Go good morning everyone. The final w', 'Good morning, everyone.')
    expect(r.mode).toBe('covered')
    expect(r.delta).toBe('')
    expect(r.carry).toBe('The final w')
  })
})

describe('stablePrefix and agreedPrefix', () => {
  it('holds back the last partial word unless sentence-terminated', () => {
    expect(stablePrefix('Today we will study photosynthesis plan')).toBe('Today we will study photosynthesis')
    expect(stablePrefix('The final word of this clip is pineapple.')).toBe('The final word of this clip is pineapple.')
    expect(stablePrefix('同学们好，今天我们学习牛顿第二')).toBe('同学们好，今天我们学习牛顿')
    expect(stablePrefix('Hello')).toBe('')
  })

  it('keeps locally agreed prefix and backs up to a word boundary', () => {
    expect(agreedPrefix('Today we study plant', 'Today we study plants through')).toBe('Today we study')
    expect(agreedPrefix('', 'Hello there')).toBe('')
    expect(agreedPrefix('We will study cells today', 'We will study cells today')).toBe('We will study cells')
  })
})

describe('English & Chinese sentence boundaries (including decimals and abbreviations)', () => {
  it('does NOT split on decimals ("3.5") or abbreviations ("Dr.", "e.g.") during a short pause', () => {
    const s = session()
    s.interim('1', 'Dr. Smith measured 3.5 meters, e.g. in water')
    s.interim('1', 'Dr. Smith measured 3.5 meters, e.g. in water today')
    s.soft()
    expect(s.finals).toEqual([])
    expect(s.shownInterim).toBe('Dr. Smith measured 3.5 meters, e.g. in water today')
    s.end('1', 'Dr. Smith measured 3.5 meters, e.g. in water today.')
    expect(s.finals).toEqual(['Dr. Smith measured 3.5 meters, e.g. in water today.'])
  })

  it('commits complete Chinese sentences on unspaced CJK punctuation (。！？)', () => {
    const s = session()
    s.interim('1', '今天我们讲排序。下一步看例子')
    s.interim('1', '今天我们讲排序。下一步看例子怎么写')
    s.soft()
    expect(s.finals).toEqual(['今天我们讲排序。'])
    expect(s.shownInterim).toBe('下一步看例子怎么写')
    s.end('1', '今天我们讲排序。下一步看例子怎么写！')
    expect(s.finals).toEqual(['今天我们讲排序。', '下一步看例子怎么写！'])
  })
})

describe('cumulative captures, revisions, repeated speech, repeated IDs, stop/flush, pause/resume', () => {
  it('real English capture with pause_commit after every update has no repeats and keeps pineapple', () => {
    const s = session()
    const steps = [
      'Go', 'Go go more', 'Go go more to everyone', 'Go go more to everyone. Today we',
      'Go good morning to everyone. Today we will study',
      'Go good morning to everyone. Today we will study photosynthesis.',
      'Go good morning everyone today. We will study photosynthesis plant.',
      'Go good morning everyone today. We will study photosynthesis, plant zosunlight',
      'Go good morning everyone today. We will study photosynthesis, plants through sunlight and',
      'Go good morning everyone today. We will study photosynthesis, plants through sunlight and urban',
      'Go good morning everyone today. We will study photosynthesis, plants through sunlight water and carbon dioxide to make glucose and oxygen. The',
      'Go good morning everyone today. We will study photosynthesis, plants through sunlight water and carbon dioxide to make glucose and oxygen. The final w',
    ]
    for (const t of steps) { s.interim('1', t); s.soft() }
    s.end('1', 'Good morning, everyone. Today we will study photosynthesis plants through sunlight, water and carbon dioxide to make glucose and oxygen.')
    s.interim('2', 'The final word of this clipis')
    s.soft()
    s.interim('2', 'The final word of this clipis pineapple.')
    s.end('2', 'The final word of this clipis pineapple.')
    s.flush()
    const joined = s.transcript
    expect((joined.match(/photosynthesis/gi) || []).length).toBe(1)
    expect((joined.match(/final word/gi) || []).length).toBe(1)
    expect(joined.endsWith('pineapple.')).toBe(true)
    expect(s.shownInterim).toBe('')
  })

  it('real Chinese capture: 西瓜 is kept once and stale flush cannot replace it', () => {
    const s = session()
    for (const t of ['质量越大需要的日期越大', '质量越大需要的日期越大。手段录音', '质量越大需要的日期越大。手段录音。这最后一个词是']) {
      s.interim('3', t)
      s.soft()
    }
    s.interim('3', '质量越大需要的日期越大。手段录音。这最后一个词是西瓜')
    s.end('3', '质量越大需要的日期越大。手段录音。这最后一个词是西瓜。')
    s.flush()
    expect(s.finals).toEqual(['质量越大需要的日期越大。', '手段录音。这最后一个词是西瓜。'])
    expect(s.transcript.split('西瓜').length - 1).toBe(1)
  })

  it('preserves legitimately repeated words and repeated consecutive sentences spoken by the user', () => {
    const s = session()
    s.end('1', 'Wait, wait, wait.')
    s.end('2', 'Yes.')
    s.end('3', 'Yes.')
    s.end('4', 'Next slide.')
    s.end('5', 'Next slide.')
    expect(s.finals).toEqual(['Wait, wait, wait.', 'Yes.', 'Yes.', 'Next slide.', 'Next slide.'])
  })

  it('handles repeated sentence identifiers: drops stale duplicates/interims while preserving genuinely new speech if an ID is reused', () => {
    const s = session()
    s.interim('1', 'Good morning everyone')
    s.end('1', 'Good morning everyone.')
    // Duplicate end and stale interim for ended sentence 1 -> MUST be dropped
    s.end('1', 'Good morning everyone.')
    s.interim('1', 'Good morning everyone')
    expect(s.finals).toEqual(['Good morning everyone.'])
    expect(s.shownInterim).toBe('')

    // Provider reuses sentence_id='1' for a completely unrelated new utterance -> MUST NOT be dropped
    s.interim('1', 'Now let us examine Newton second law')
    expect(s.shownInterim).toBe('Now let us examine Newton second law')
    s.end('1', 'Now let us examine Newton second law.')
    expect(s.finals).toEqual(['Good morning everyone.', 'Now let us examine Newton second law.'])
  })

  it('sentence boundary change: early re-cut carries overshoot to sentence 2 without dropping unrelated sentence 2', () => {
    const s1 = session()
    s1.interim('1', 'Good morning everyone. The final w')
    s1.hard()
    s1.end('1', 'Good morning, everyone.')
    s1.interim('2', 'The final word is pineapple.')
    s1.end('2', 'The final word is pineapple.')
    expect(s1.transcript).toContain('Good morning everyone.')
    expect(s1.transcript).toContain('pineapple.')
    expect((s1.transcript.match(/final/gi) || []).length).toBe(1)

    // Unrelated sentence 2 after carry is NOT dropped
    const s2 = session()
    s2.interim('1', 'We study attention and transformation. The final w')
    s2.hard()
    s2.end('1', 'We study attention and transformation.')
    s2.end('2', 'Now consider revolution.')
    expect(s2.finals.at(-1)).toBe('Now consider revolution.')
  })

  it('late final events, Stop flush ordering, and trailing sentence_end after flush', () => {
    const s = session()
    s.interim('1', 'The final word of this clip')
    s.flush()
    s.flush() // idempotent second flush
    s.interim('1', 'The final word of this clip extra') // interims after Stop are ignored
    expect(s.shownInterim).toBe('')
    s.end('1', 'The final word of this clip is pineapple.') // trailing sentence_end adds only new words
    expect(s.finals).toEqual(['The final word of this clip', 'is pineapple.'])
    expect(s.transcript).toBe('The final word of this clip is pineapple.')
  })

  it('Pause and Resume keeps pre-pause and post-resume speech exactly once', () => {
    const s = session()
    s.interim('1', 'Today we will study')
    s.interim('1', 'Today we will study photosynthesis')
    s.hard()
    s.interim('2', 'Plants use sunlight')
    s.interim('2', 'Plants use sunlight, water and carbon dioxide.')
    s.end('2', 'Plants use sunlight, water and carbon dioxide.')
    s.flush()
    expect(s.finals).toEqual(['Today we will study photosynthesis', 'Plants use sunlight, water and carbon dioxide.'])
  })

  it('major ASR revision before commit replaces the gray line cleanly with zero duplicate finals', () => {
    const s = session()
    s.interim('1', 'Go go more')
    expect(s.shownInterim).toBe('Go go more')
    s.interim('1', 'Totally revised lecture opening statement')
    expect(s.shownInterim).toBe('Totally revised lecture opening statement')
    s.end('1', 'Totally revised lecture opening statement.')
    expect(s.finals).toEqual(['Totally revised lecture opening statement.'])
  })

  it('emits nothing after close()', () => {
    const s = session()
    s.interim('1', 'Some words')
    s.close()
    s.soft()
    s.end('1', 'Some words.')
    s.flush()
    expect(s.finals).toEqual([])
  })
})
