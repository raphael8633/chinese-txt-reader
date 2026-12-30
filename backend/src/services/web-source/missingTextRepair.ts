import { Converter } from 'opencc-js'

/**
 * Cross-source missing-text repair. A web chapter sometimes lacks a few characters or a clause
 * that other sources of the same work still have (upstream transcription loss, ad filters that
 * also hit prose). Given the primary text and the same chapter from sibling sources, insert a
 * run the primary lacks when any source has it; runs every source lacks stay missing. Lossy
 * sources often share one upstream, so a second source lacking the run is no evidence against it.
 *
 * Only pure insertions inside one line count: the run must sit between ANCHOR characters that
 * match exactly on both sides, with nothing of the primary's own text replaced. The one
 * replacement is a site's censor mask (*): a source with real text there fills it, also when the
 * mask ends or opens a paragraph, as long as that text sits on the mask's side of the break. Comparison
 * ignores whitespace, punctuation and character forms (範/范, 隻/只, 麽/麼) so quote styles and
 * a source's conversion choices do not read as differences.
 */

export interface MissingTextRepair {
  /** Insert position in the primary text (UTF-16 index), right after the left anchor character. */
  at: number
  /** Donor text inserted. Where the primary already has punctuation here, the donor's own edge punctuation is dropped. */
  text: string
  /** UTF-16 length of the primary's censor mask at `at` that `text` replaces; absent for a pure insertion. */
  replace?: number
  /** Sources that have the run / that lack it (the primary included). */
  votes: { have: number; lack: number }
}

export const REPAIR_ANCHOR = 6
export const REPAIR_MAX_RUN = 30
/** Donors that differ more than this (edit distance in comparable chars) are a different version. */
const MAX_EDIT_DISTANCE = 1500
/** Share of comparable chars that must match; below it the donor is another edition of the chapter. */
const MIN_SIMILARITY = 0.9
/** More candidate repairs than this in one chapter means the sources disagree too much to trust. */
export const MAX_REPAIRS_PER_CHAPTER = 20

/** One form per character for comparison: sources differ in 範/范, 隻/只, 裡/里, 麽/麼. */
const toSimplifiedChars = Converter({ from: 'tw', to: 'cn' })
const toTraditionalText = Converter({ from: 'cn', to: 'tw' })
const charForms = new Map<string, string>()
function charForm(ch: string): string {
  let form = charForms.get(ch)
  if (form === undefined) {
    // Converted to a fixed point: OpenCC maps 麼 to 么 but an already simplified 么 on to 幺.
    form = ch.toLowerCase()
    for (let step = 0; step < 3; step += 1) {
      const next = toSimplifiedChars(form)
      if (next === form) break
      form = next
    }
    charForms.set(ch, form)
  }
  return form
}

const scriptMarks = new Map<string, -1 | 0 | 1>()
/** 1 for a traditional-only character, -1 for a simplified-only one, 0 for one both scripts share. */
function scriptMark(ch: string): -1 | 0 | 1 {
  let mark = scriptMarks.get(ch)
  if (mark === undefined) {
    // Simplified first: tw→cn also moves a few simplified characters (么 → 幺).
    mark = toTraditionalText(ch) !== ch ? -1 : toSimplifiedChars(ch) !== ch ? 1 : 0
    scriptMarks.set(ch, mark)
  }
  return mark
}

function scriptOf(text: string): 'traditional' | 'simplified' | null {
  let score = 0
  for (const ch of text) score += scriptMark(ch)
  return score > 0 ? 'traditional' : score < 0 ? 'simplified' : null
}

/** The donor in the primary's script, so text taken from it reads like the rest of the chapter. */
function inPrimaryScript(primaryScript: ReturnType<typeof scriptOf>, donor: string): string {
  const donorScript = scriptOf(donor)
  if (!primaryScript || !donorScript || primaryScript === donorScript) return donor
  return primaryScript === 'traditional' ? toTraditionalText(donor) : toSimplifiedChars(donor)
}

/** A site's censor mask: a run of asterisks standing for a word. */
const MASK = /[*＊]+/

/** Text that is boilerplate, not story: never inserted. */
// Regional term swaps (福馬林/福爾馬林, 肯亞/肯尼亞) differ in characters but not in content.
const toMainlandPhrases = Converter({ from: 'twp', to: 'cn' })
/** Transliterations the OpenCC phrase table leaves apart, as mainland spellings. */
const TERM_SWAPS: Array<[RegExp, string]> = [[/福马林/g, '福尔马林']]
const toMainland = (text: string) => TERM_SWAPS.reduce((out, [from, to]) => out.replace(from, to), toMainlandPhrases(text))

const EDGE_PUNCTUATION = /^[\p{P}\p{Z}\s]+|[\p{P}\p{Z}\s]+$/gu
const ONLY_PUNCTUATION = /^[\p{P}\p{Z}\s]*$/u

const BOILERPLATE = /https?|www|網址|本站|域名|首發|書簽|書友|月票|推薦票|訂閱|更新最快|電腦端|手機版|本章完/i

interface Comparable { chars: string[]; pos: number[] }

function isComparable(ch: string): boolean {
  return /[\p{L}\p{N}]/u.test(ch)
}

function toComparable(text: string): Comparable {
  const chars: string[] = []
  const pos: number[] = []
  let index = 0
  for (const ch of text) {
    if (isComparable(ch)) {
      chars.push(charForm(ch))
      pos.push(index)
    }
    index += ch.length
  }
  return { chars, pos }
}

/**
 * Myers diff on comparable chars; returns for each primary index the matched donor index or -1.
 * Null when the texts are further apart than MAX_EDIT_DISTANCE.
 */
function matchPrimaryToDonor(a: string[], b: string[]): Int32Array | null {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, MAX_EDIT_DISTANCE)
  const offset = max + 1
  let v: Int32Array = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  let found = -1
  outer: for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
        ? v[offset + k + 1]
        : v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1 }
      v[offset + k] = x
      if (x >= n && y >= m) { found = d; break outer }
    }
  }
  if (found < 0) return null
  const match = new Int32Array(n).fill(-1)
  let x = n
  let y = m
  for (let d = found; d > 0; d -= 1) {
    v = trace[d]
    const k = x - y
    const prevK = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) ? k + 1 : k - 1
    const prevX = v[offset + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) { x -= 1; y -= 1; match[x] = y }
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) { x -= 1; y -= 1; match[x] = y }
  return match
}

interface DonorView { text: string; cmp: Comparable; match: Int32Array }

/** True when primary indices [from, to) all match consecutive donor indices. */
function anchored(match: Int32Array, from: number, to: number): boolean {
  if (from < 0 || to > match.length) return false
  for (let i = from; i < to; i += 1) {
    if (match[i] < 0) return false
    if (i > from && match[i] !== match[i - 1] + 1) return false
  }
  return true
}

/** Share of the primary's comparable chars found in the donor. */
function similarity(match: Int32Array): number {
  let matched = 0
  for (const index of match) if (index >= 0) matched += 1
  return matched / match.length
}

function comparableOf(text: string): string {
  return toComparable(text).chars.join('')
}

export function findMissingTextRepairs(primary: string, donorTexts: string[]): MissingTextRepair[] {
  const candidates = findMissingTextCandidates(primary, donorTexts)
  return candidates.length > MAX_REPAIRS_PER_CHAPTER ? [] : candidates
}

/** Every candidate repair, before the per-chapter cap. */
export function findMissingTextCandidates(primary: string, donorTexts: string[]): MissingTextRepair[] {
  const p = toComparable(primary)
  if (p.chars.length < REPAIR_ANCHOR * 2) return []
  const donors: DonorView[] = []
  const primaryScript = scriptOf(primary)
  for (const donorText of donorTexts) {
    const text = inPrimaryScript(primaryScript, donorText)
    const cmp = toComparable(text)
    const match = matchPrimaryToDonor(p.chars, cmp.chars)
    if (match && similarity(match) >= MIN_SIMILARITY) donors.push({ text, cmp, match })
  }
  if (donors.length === 0) return []

  const charEnd = (text: string, index: number) => index + [...text.slice(index, index + 2)][0].length
  const repairs: MissingTextRepair[] = []
  // Gap g sits between primary comparable chars g-1 and g.
  for (let g = REPAIR_ANCHOR; g <= p.chars.length - REPAIR_ANCHOR; g += 1) {
    const at = charEnd(primary, p.pos[g - 1])
    const between = primary.slice(at, p.pos[g])
    if (!ONLY_PUNCTUATION.test(between)) continue
    // A masked word is replaced only by a source's real text, never filled around (that would double it).
    const mask = MASK.exec(between)
    if (mask && mask[0].length !== between.replace(/[^*＊]/g, '').length) continue
    // Only a mask may sit at a paragraph break, and the donor's text must stay on the mask's side of it.
    let side: 'before' | 'after' | null = null
    if (between.includes('\n')) {
      if (!mask) continue
      if (mask.index + mask[0].length <= between.indexOf('\n')) side = 'before'
      else if (mask.index > between.lastIndexOf('\n')) side = 'after'
      else continue
    }
    const groups = new Map<string, { text: string; have: number }>()
    let lack = 1
    for (const donor of donors) {
      if (!anchored(donor.match, g - REPAIR_ANCHOR, g) || !anchored(donor.match, g, g + REPAIR_ANCHOR)) continue
      const left = donor.match[g - 1]
      const right = donor.match[g]
      if (right === left + 1) { lack += 1; continue }
      if (right - left - 1 > REPAIR_MAX_RUN) continue
      let text = donor.text.slice(charEnd(donor.text, donor.cmp.pos[left]), donor.cmp.pos[right])
      if (side) {
        const lines = text.split('\n')
        if (lines.length < 2) continue
        const kept = side === 'before' ? lines[0] : lines[lines.length - 1]
        const rest = side === 'before' ? lines.slice(1) : lines.slice(0, -1)
        if (!rest.every((line) => ONLY_PUNCTUATION.test(line))) continue
        text = kept
      }
      if (/\n|[*＊]/.test(text) || BOILERPLATE.test(text) || BOILERPLATE.test(toTraditionalText(text))) continue
      // OpenCC turns 划着 into 劃著名; the extra 名 is a conversion artifact, not lost text.
      if (text === '名' && donor.cmp.chars[left] === charForm('著')) continue
      if (between) text = text.replace(EDGE_PUNCTUATION, '')
      if (!text) continue
      // Same content once regional terms are unified: not a loss.
      const primaryWindow = primary.slice(p.pos[g - REPAIR_ANCHOR], charEnd(primary, p.pos[g + REPAIR_ANCHOR - 1]))
      const donorWindow = donor.text.slice(donor.cmp.pos[left - REPAIR_ANCHOR + 1], charEnd(donor.text, donor.cmp.pos[right + REPAIR_ANCHOR - 1]))
      if (comparableOf(toMainland(primaryWindow)) === comparableOf(toMainland(donorWindow))) continue
      const key = donor.cmp.chars.slice(left + 1, right).join('')
      const group = groups.get(key) ?? { text, have: 0 }
      group.have += 1
      groups.set(key, group)
    }
    const best = [...groups.values()].sort((x, y) => y.have - x.have)[0]
    if (!best) continue
    repairs.push(mask
      ? { at: at + mask.index, text: best.text, replace: mask[0].length, votes: { have: best.have, lack } }
      : { at, text: best.text, votes: { have: best.have, lack } })
  }
  return repairs
}

export function applyMissingTextRepairs(primary: string, repairs: MissingTextRepair[]): string {
  let result = primary
  for (const repair of [...repairs].sort((x, y) => y.at - x.at)) {
    result = result.slice(0, repair.at) + repair.text + result.slice(repair.at + (repair.replace ?? 0))
  }
  return result
}

/** Below this bigram overlap (Dice, over comparable chars) two copies of a chapter are different editions. */
export const OTHER_EDITION_SIMILARITY = 0.9

/**
 * Whether a source's copy of the chapter is another edition (rewritten or a different
 * chapter under the same name) rather than the same text with a few losses. Lost words,
 * punctuation and character forms leave the bigram overlap near 1; a rewrite drops it.
 */
export function isOtherEdition(primary: string, donor: string): boolean {
  const bigrams = (text: string) => {
    const chars = toComparable(text).chars
    const counts = new Map<string, number>()
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const gram = chars[i] + chars[i + 1]
      counts.set(gram, (counts.get(gram) ?? 0) + 1)
    }
    return { counts, total: Math.max(0, chars.length - 1) }
  }
  const a = bigrams(primary)
  const b = bigrams(donor)
  if (a.total + b.total === 0) return false
  let shared = 0
  for (const [gram, count] of a.counts) shared += Math.min(count, b.counts.get(gram) ?? 0)
  return (2 * shared) / (a.total + b.total) < OTHER_EDITION_SIMILARITY
}
