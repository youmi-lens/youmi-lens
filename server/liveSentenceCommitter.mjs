/**
 * Live-caption sentence committer for cumulative-hypothesis ASR providers (DashScope Paraformer).
 *
 * PROVIDER SCOPE
 * --------------
 * DashScope Paraformer streams ONE growing, mutable hypothesis per `sentence_id` and often keeps
 * `sentence_end=false` for 30+ seconds across multiple spoken sentences. Server-side pause timers
 * commit stable portions incrementally so captions appear live without waiting for `sentence_end`.
 * Deepgram Nova-3, by contrast, already emits disjoint incremental `is_final: true` chunks per
 * audio slice and does NOT route through this committer.
 *
 * APPEND-ONLY PROTOCOL NOTE
 * -------------------------
 * The wire protocol (`stream_interim` replacing gray text; `stream_final` appending immutable
 * finalized segments) is append-only for compatibility with shipped iPad and Desktop clients.
 * Once a segment is committed as `stream_final`, retrospective ASR rewrites of earlier committed
 * words cannot be retracted on the wire without a future versioned replace/retract event. This
 * committer minimizes premature commits (short pauses only commit complete, locally-agreed
 * sentences) and aligns revised hypotheses using word-boundary/overlap-verified anchors so speech
 * is neither silently dropped nor duplicated.
 */

const SIG = /[\p{L}\p{N}]/u
const LEADING_PUNCT = /^[\s,.;:!?，。；：！？、…"'“”‘’)\]）】]+/u
const SENTENCE_END_PUNCT = /[.!?。！？]["'”’)\]）】]*$/u
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/
const MAX_REMEMBERED_ENDED = 256
const SENTENCE_BOUNDARY = /[.!?。！？]["'”’)\]）】]*/gu
const ABBREV_END = /\b(?:e\.g|i\.e|dr|mr|mrs|ms|prof|vs|etc|fig|eq|no|st|jr|sr)\.$/i

/**
 * A short pause only commits COMPLETE sentences inside the agreed text. Words inside a sentence
 * that is still being spoken are the part ASR revises most, so they stay in the gray line.
 */
function completeSentencesOf(agreed) {
  const t = (agreed || '').trim()
  let end = -1
  for (const m of t.matchAll(SENTENCE_BOUNDARY)) {
    const boundaryEnd = m.index + m[0].length
    const after = t[boundaryEnd]
    const beforeSlice = t.slice(0, boundaryEnd)
    // Skip decimals ("3.5") and common Latin abbreviations ("Dr. Smith", "e.g. plants")
    if (m[0] === '.' && ABBREV_END.test(beforeSlice)) continue
    if (after === undefined || /\s/.test(after) || CJK.test(after) || CJK.test(m[0])) {
      end = boundaryEnd
    }
  }
  const cut = end < 0 ? '' : t.slice(0, end).trim()
  return (cut.match(/[\p{L}\p{N}]/gu) || []).length >= 2 ? cut : ''
}

function significant(s) {
  let sig = ''
  const map = []
  let i = 0
  for (const ch of s) {
    if (SIG.test(ch)) {
      sig += ch.toLowerCase()
      map.push(i)
    }
    i += ch.length
  }
  return { sig, map }
}

function afterSigIndex(s, map, sigIndexInclusive) {
  const at = map[sigIndexInclusive]
  const ch = String.fromCodePoint(s.codePointAt(at))
  return at + ch.length
}

/** Extract lowercased significant word tokens with their start/end indices in `significant(s).sig`. */
function significantWords(s) {
  const words = []
  let sigIdx = 0
  let cur = ''
  let start = 0
  for (const ch of s) {
    if (SIG.test(ch)) {
      if (!cur) start = sigIdx
      cur += ch.toLowerCase()
      sigIdx += 1
    } else if (cur) {
      words.push({ text: cur, start, end: sigIdx })
      cur = ''
    }
  }
  if (cur) words.push({ text: cur, start, end: sigIdx })
  return words
}

/** Dice-like overlap ratio of character bigrams (CJK/unspaced) or significant words (Latin). */
function similarityScore(a, b) {
  const sa = significant(a).sig
  const sb = significant(b).sig
  if (!sa || !sb) return 0
  if (sa === sb) return 1
  if (CJK.test(sa) || CJK.test(sb)) {
    const bg = (s) => {
      const counts = new Map()
      const arr = Array.from(s)
      if (arr.length < 2) {
        counts.set(s, 1)
        return counts
      }
      for (let i = 0; i < arr.length - 1; i++) {
        const g = arr[i] + arr[i + 1]
        counts.set(g, (counts.get(g) || 0) + 1)
      }
      return counts
    }
    const ma = bg(sa)
    const mb = bg(sb)
    let inter = 0
    let totalA = 0
    let totalB = 0
    for (const v of ma.values()) totalA += v
    for (const v of mb.values()) totalB += v
    for (const [k, v] of ma) inter += Math.min(v, mb.get(k) || 0)
    return (2 * inter) / Math.max(1, totalA + totalB)
  }
  const wa = significantWords(a).map((w) => w.text)
  const wb = significantWords(b).map((w) => w.text)
  if (!wa.length || !wb.length) return 0
  const ca = new Map()
  const cb = new Map()
  for (const w of wa) ca.set(w, (ca.get(w) || 0) + 1)
  for (const w of wb) cb.set(w, (cb.get(w) || 0) + 1)
  let inter = 0
  for (const [k, v] of ca) inter += Math.min(v, cb.get(k) || 0)
  return (2 * inter) / (wa.length + wb.length)
}

/**
 * Find all occurrences of `needle` inside `haystack` where, for Latin text, the match starts and
 * ends on word boundaries (using `wordStarts` / `wordEnds` sets). Pick the occurrence whose end
 * offset is closest to `preferredEnd` so legitimately repeated words later in the text are NOT
 * swallowed by a greedy `lastIndexOf`.
 */
function findNearestAnchor(haystack, needle, preferredEnd, wordStarts = null, wordEnds = null) {
  if (!needle || needle.length > haystack.length) return -1
  let bestIdx = -1
  let bestDist = Infinity
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx < 0) break
    const end = idx + needle.length
    const boundaryOk = !wordStarts || (wordStarts.has(idx) && wordEnds.has(end))
    if (boundaryOk) {
      const dist = Math.abs(end - preferredEnd)
      if (dist < bestDist) {
        bestDist = dist
        bestIdx = idx
      }
    }
    from = idx + 1
  }
  return bestIdx
}

/** True when text is predominantly CJK (or ends in CJK), so mixed Latin text with a stray CJK char still uses word boundaries. */
function isCjkTail(s) {
  const sig = significant(s).sig
  if (!sig) return false
  const chars = Array.from(sig)
  const tail = chars.slice(-4).join('')
  if (CJK.test(tail)) return true
  const cjkCount = chars.filter((ch) => CJK.test(ch)).length
  return cjkCount * 2 >= chars.length
}

/**
 * Detect whether `text` is genuinely already covered by a prefix of `committed` (e.g., DashScope
 * re-cut the sentence boundary earlier than a previous pause-commit).
 *
 * Strictly guarded against short suffix collisions (e.g. "transformation" vs "revolution"):
 *   - `T` cannot be substantially longer than `C`.
 *   - Either `C.sig` starts with `T.sig`, OR a substantial word-boundary-aligned suffix of `T`
 *     matches inside `C` AND the portion of `T` before/including the match has high similarity
 *     (>= 0.6) with `C`'s prefix up to that match.
 */
function detectCoveredPrefix(c, C, t, T) {
  if (C.sig.startsWith(T.sig)) {
    if (T.sig.length >= C.sig.length) return { delta: '', mode: 'covered', carry: '' }
    const carry = c.slice(afterSigIndex(c, C.map, T.sig.length - 1)).replace(LEADING_PUNCT, '').trim()
    return { delta: '', mode: 'covered', carry }
  }

  // A hypothesis longer than committed (+ minor correction margin) carries new speech, never "covered".
  if (T.sig.length > C.sig.length + 4) return null

  const isCjk = isCjkTail(c) || isCjkTail(t)
  if (isCjk) {
    const tChars = Array.from(T.sig)
    const minLen = Math.min(4, tChars.length)
    if (tChars.length < 4) return null
    for (let L = Math.min(16, tChars.length); L >= minLen; L--) {
      const suffix = tChars.slice(-L).join('')
      const idx = C.sig.indexOf(suffix)
      if (idx >= 0) {
        const end = idx + suffix.length
        const cPrefix = c.slice(0, afterSigIndex(c, C.map, end - 1))
        if (similarityScore(cPrefix, t) >= 0.6) {
          if (end >= C.sig.length) return { delta: '', mode: 'covered', carry: '' }
          const carry = c.slice(afterSigIndex(c, C.map, end - 1)).replace(LEADING_PUNCT, '').trim()
          return { delta: '', mode: 'covered', carry }
        }
      }
    }
    return null
  }

  // Latin: anchor on whole words at the end of T (at least 2 words, or 1 word >= 6 chars if T is 1 word)
  const cWords = significantWords(c)
  const tWords = significantWords(t)
  if (!tWords.length || !cWords.length) return null
  const cStarts = new Set(cWords.map((w) => w.start))
  const cEnds = new Set(cWords.map((w) => w.end))

  const minWords = tWords.length >= 2 ? 2 : 1
  for (let wCount = Math.min(4, tWords.length); wCount >= minWords; wCount--) {
    const slice = tWords.slice(-wCount)
    const needle = slice.map((w) => w.text).join('')
    if (wCount === 1 && needle.length < 6) continue
    const idx = findNearestAnchor(C.sig, needle, T.sig.length, cStarts, cEnds)
    if (idx >= 0) {
      const end = idx + needle.length
      const cPrefix = c.slice(0, afterSigIndex(c, C.map, end - 1))
      if (similarityScore(cPrefix, t) >= 0.6) {
        if (end >= C.sig.length) return { delta: '', mode: 'covered', carry: '' }
        const carry = c.slice(afterSigIndex(c, C.map, end - 1)).replace(LEADING_PUNCT, '').trim()
        return { delta: '', mode: 'covered', carry }
      }
    }
  }
  return null
}

/**
 * Align a revised hypothesis `t` against already-committed `c`, anchoring on word-boundary tail
 * phrases (Latin) or >= 3-char tail phrases (CJK) nearest `C.sig.length` so:
 *   - Short 4-char sub-word suffix collisions ("tion") NEVER falsely cut inside new words.
 *   - Legitimately repeated words later in the hypothesis are NEVER swallowed by `lastIndexOf`.
 *   - Completely unrelated major revisions fall through to `unaligned` instead of losing speech.
 */
function alignRevisedTail(c, C, t, T) {
  const isCjk = isCjkTail(c) || isCjkTail(t)

  if (isCjk) {
    const cChars = Array.from(C.sig)
    for (const drop of [0, 2, 4]) {
      if (cChars.length - drop < 3) continue
      const variant = cChars.slice(0, cChars.length - drop)
      for (let L = Math.min(12, variant.length); L >= 3; L--) {
        const needle = variant.slice(-L).join('')
        const idx = findNearestAnchor(T.sig, needle, variant.length)
        if (idx >= 0) {
          const end = idx + needle.length
          const tPrefix = t.slice(0, afterSigIndex(t, T.map, end - 1))
          // Require prefix similarity unless the anchor itself is very specific (>= 6 CJK chars)
          if (L >= 6 || similarityScore(c, tPrefix) >= 0.45) {
            const cut = afterSigIndex(t, T.map, end - 1)
            const delta = t.slice(cut).replace(LEADING_PUNCT, '').trim()
            return { delta: SIG.test(delta) ? delta : '', mode: 'aligned' }
          }
        }
      }
    }
    return null
  }

  // Latin: match whole word sequences from the tail of `committed` (trying dropping 0, 1, or 2
  // revised trailing words), anchored on word boundaries nearest the expected committed length.
  const cWords = significantWords(c)
  const tWords = significantWords(t)
  if (!cWords.length || !tWords.length) return null
  const tStarts = new Set(tWords.map((w) => w.start))
  const tEnds = new Set(tWords.map((w) => w.end))

  for (const drop of [0, 1, 2]) {
    const usable = cWords.length - drop
    if (usable <= 0) continue
    const baseWords = cWords.slice(0, usable)
    const expectedEnd = baseWords[baseWords.length - 1].end
    for (let wCount = Math.min(4, baseWords.length); wCount >= 1; wCount--) {
      const anchorWords = baseWords.slice(-wCount)
      const needle = anchorWords.map((w) => w.text).join('')
      // Single-word anchors must be substantial (>= 5 chars) AND corroborated by prefix similarity;
      // 2+ word anchors must be >= 6 chars total (or corroborated by prefix similarity).
      if (wCount === 1 && needle.length < 5) continue
      const idx = findNearestAnchor(T.sig, needle, expectedEnd, tStarts, tEnds)
      if (idx >= 0) {
        const end = idx + needle.length
        const tPrefix = t.slice(0, afterSigIndex(t, T.map, end - 1))
        const prefixSim = similarityScore(c, tPrefix)
        const strongAnchor = wCount >= 2 && needle.length >= 10
        if (strongAnchor || prefixSim >= 0.45) {
          const cut = afterSigIndex(t, T.map, end - 1)
          const delta = t.slice(cut).replace(LEADING_PUNCT, '').trim()
          return { delta: SIG.test(delta) ? delta : '', mode: 'aligned' }
        }
      }
    }
  }
  return null
}

/**
 * What of `text` is NOT yet covered by `committed`?
 * @returns {{ delta: string, mode: 'fresh'|'extend'|'covered'|'aligned'|'unaligned', carry?: string }}
 */
export function remainderAfter(committed, text) {
  const t = (text || '').trim()
  const c = (committed || '').trim()
  if (!t) return { delta: '', mode: 'extend' }
  const C = significant(c)
  if (!C.sig) return { delta: t, mode: 'fresh' }
  const T = significant(t)

  // 1. Normal growth: the hypothesis still starts with everything already committed.
  if (T.sig.startsWith(C.sig)) {
    const cut = afterSigIndex(t, T.map, C.sig.length - 1)
    const delta = t.slice(cut).replace(LEADING_PUNCT, '').trim()
    return { delta: SIG.test(delta) ? delta : '', mode: 'extend' }
  }

  // 2. The hypothesis is already covered by a prefix of committed (e.g. ASR re-cut the sentence
  //    boundary earlier than a prior pause commit). Guarded against short suffix collisions.
  const covered = detectCoveredPrefix(c, C, t, T)
  if (covered) return covered

  // 3. ASR revised words inside the committed part; anchor on a verified word-boundary / CJK tail
  //    closest to the committed offset and emit only what follows.
  const aligned = alignRevisedTail(c, C, t, T)
  if (aligned) return aligned

  // 4. Nothing lines up safely. Never silently discard speech: emit the hypothesis.
  return { delta: t, mode: 'unaligned' }
}

/** Hold back the last, possibly partial, word of a hypothesis that no later hypothesis has confirmed. */
export function stablePrefix(text) {
  const t = (text || '').trim()
  if (!t) return ''
  if (SENTENCE_END_PUNCT.test(t)) return t
  const lastSpace = t.search(/\s+\S*$/)
  if (lastSpace > 0) return t.slice(0, lastSpace).trim()
  const chars = Array.from(t)
  if (chars.length > 4 && CJK.test(t)) return chars.slice(0, -2).join('')
  return ''
}

/**
 * The part of the current hypothesis that two consecutive hypotheses agree on ("local agreement").
 */
export function agreedPrefix(prev, text) {
  const a = Array.from((prev || '').trim())
  const b = Array.from((text || '').trim())
  if (!a.length || !b.length) return ''
  let i = 0
  const n = Math.min(a.length, b.length)
  while (i < n && a[i].toLowerCase() === b[i].toLowerCase()) i++
  if (i === 0) return ''
  if (i === a.length && i === b.length) return stablePrefix(b.join(''))
  let cut = i
  const left = b[i - 1]
  const right = b[i]
  const midWord = right !== undefined && /\S/.test(left) && /\S/.test(right) && !CJK.test(left) && !CJK.test(right)
  if (midWord) while (cut > 0 && /\S/.test(b[cut - 1])) cut--
  return b.slice(0, cut).join('').trim()
}

/**
 * True when `incoming` is a stale/duplicate echo of an already-ended sentence's text rather than
 * a brand-new utterance that happens to reuse a `sentence_id`.
 */
function isStaleEchoOfEnded(endedText, incoming) {
  const eSig = significant(endedText).sig
  const iSig = significant(incoming).sig
  if (!iSig) return true
  if (!eSig) return false
  if (eSig === iSig || eSig.startsWith(iSig) || iSig.startsWith(eSig)) return true
  return similarityScore(endedText, incoming) >= 0.35
}

/**
 * @typedef {{ finals: Array<{ text: string, reason: string }>, interim: string | null }} Actions
 */
export function createSentenceCommitter() {
  /** @type {{ id: string|null, text: string, prev: string, committed: string } | null} */
  let open = null
  /** @type {Map<string, string>} id -> last ended full text */
  const ended = new Map()
  let carry = ''
  let stopped = false
  let closed = false

  const none = () => ({ finals: [], interim: null })

  function rememberEnded(id, text) {
    if (id === null) return
    ended.set(id, (text || '').trim())
    if (ended.size > MAX_REMEMBERED_ENDED) {
      ended.delete(ended.keys().next().value)
    }
  }

  const num = (id) => (id !== null && /^-?\d+$/.test(String(id)) ? Number(id) : null)

  function isOlderThanOpen(id) {
    return Boolean(
      id !== null
      && open
      && open.id !== null
      && num(id) !== null
      && num(open.id) !== null
      && num(id) < num(open.id),
    )
  }

  function isDuplicateOfEnded(id, text) {
    if (id === null || !ended.has(id)) return false
    const prevEnded = ended.get(id)
    if (isStaleEchoOfEnded(prevEnded, text)) return true
    // Provider reused this sentence_id for genuinely unrelated new speech: allow it instead of
    // silently dropping the new utterance.
    ended.delete(id)
    return false
  }

  function commitRest(reason) {
    if (!open) return null
    const r = remainderAfter(open.committed, open.text)
    open.committed = open.text
    return r.delta ? { text: r.delta, reason } : null
  }

  return {
    /** A non-final hypothesis for sentence `id`. */
    interim(id, text) {
      if (closed || stopped) return none()
      const t = (text || '').trim()
      if (!t) return none()
      const key = id === null || id === undefined ? null : String(id)
      if (isOlderThanOpen(key) || isDuplicateOfEnded(key, t)) return none()
      const out = none()
      if (open && key !== null && open.id !== null && open.id !== key) {
        const f = commitRest('sentence_switch')
        if (f) out.finals.push(f)
        rememberEnded(open.id, open.text)
        open = null
        carry = ''
      }
      if (!open) {
        open = { id: key, text: '', prev: '', committed: carry }
        carry = ''
      } else if (open.id === null) {
        open.id = key
      }
      open.prev = open.text
      open.text = t
      const r = remainderAfter(open.committed, t)
      out.interim = r.delta || null
      return out
    },

    /** Provider says sentence `id` is complete, with its final text. */
    sentenceEnd(id, text) {
      if (closed) return none()
      const t = (text || '').trim()
      const key = id === null || id === undefined ? null : String(id)
      if (isOlderThanOpen(key) || isDuplicateOfEnded(key, t)) return none()
      const out = none()
      if (open && key !== null && open.id !== null && open.id !== key) {
        const f = commitRest('sentence_switch')
        if (f) out.finals.push(f)
        rememberEnded(open.id, open.text)
        open = null
        carry = ''
      }
      const committed = open ? open.committed : carry
      let nextCarry = ''
      if (t) {
        const r = remainderAfter(committed, t)
        if (r.delta) out.finals.push({ text: r.delta, reason: 'api_sentence_end' })
        else if (r.mode === 'covered') nextCarry = r.carry || ''
      }
      rememberEnded(key !== null ? key : open ? open.id : null, t || open?.text || '')
      open = null
      carry = nextCarry
      return out
    },

    /** Speech has paused. `hard` = a long pause: commit the held-back tail as well. */
    pause(hard) {
      if (closed || stopped || !open) return none()
      const target = hard ? open.text : completeSentencesOf(agreedPrefix(open.prev, open.text))
      if (!target) return none()
      const r = remainderAfter(open.committed, target)
      if (!r.delta) return none()
      open.committed = target
      const tail = remainderAfter(open.committed, open.text).delta
      return { finals: [{ text: r.delta, reason: hard ? 'pause_commit_hard' : 'pause_commit' }], interim: tail || null }
    },

    /** The user stopped. Commit what is pending exactly once; ignore later interims. */
    flush() {
      if (closed) return none()
      const f = commitRest('flush_on_finish_task')
      stopped = true
      return { finals: f ? [f] : [], interim: null }
    },

    close() {
      closed = true
      open = null
    },

    /** For logs/tests only. */
    snapshot() {
      return { open: open ? { ...open } : null, carry, stopped, closed, ended: [...ended.keys()] }
    },
  }
}
