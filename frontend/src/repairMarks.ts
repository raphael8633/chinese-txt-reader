import type { ReaderSettings, RepairRange } from './api.js'
import { webChapterParagraphs, type HardWrapHandling } from './utils/readerUtils.js'

/**
 * Marks text filled in from other sources (cross-source missing-text repair) on the
 * reading page. The server gives each run as offsets in the chapter text; the reader
 * drops ad lines, converts and splits that text before showing it, so the runs are
 * carried through the same steps between two noncharacters and read back per paragraph.
 * A paragraph whose shown text the markers would change gets no marks: the shown text
 * and everything measured from it (progress anchors, row heights) stay as they are.
 *
 * Marks are painted with the CSS Custom Highlight API, which styles ranges of the
 * paragraph's single text node without adding elements or changing layout.
 */

const OPEN = '﷐'
const CLOSE = '﷑'
const SENTINELS = /[﷐﷑]/

export const REPAIR_HIGHLIGHT = 'raph-repair'

/** Per body paragraph of the chapter (indices into `shown`), the runs to mark; empty when none. */
export function repairMarksByParagraph(
  title: string,
  text: string,
  repairs: RepairRange[],
  transform: (text: string) => string,
  mergeHardWrap: HardWrapHandling,
  shown: string[],
): RepairRange[][] {
  if (repairs.length === 0 || SENTINELS.test(text)) return []
  let marked = ''
  let at = 0
  for (const { start, end } of [...repairs].sort((a, b) => a.start - b.start)) {
    if (start < at || end <= start || end > text.length) return []
    marked += text.slice(at, start) + OPEN + text.slice(start, end) + CLOSE
    at = end
  }
  marked += text.slice(at)

  const paragraphs = webChapterParagraphs(title, marked, transform, mergeHardWrap)
  if (paragraphs.length !== shown.length) return []
  let open = false
  return paragraphs.map((paragraph, index) => {
    let plain = ''
    const marks: RepairRange[] = []
    let markStart = open ? 0 : -1
    for (const ch of paragraph) {
      if (ch === OPEN) { open = true; markStart = plain.length; continue }
      if (ch === CLOSE) {
        if (open && plain.length > markStart) marks.push({ start: markStart, end: plain.length })
        open = false
        continue
      }
      plain += ch
    }
    if (open && plain.length > markStart) marks.push({ start: markStart, end: plain.length })
    return plain === shown[index] ? marks : []
  })
}

/** The stylesheet rule for the marks; empty when marking is off. */
export function repairMarkCss(settings: Pick<ReaderSettings, 'repairMark' | 'repairMarkColor'>): string {
  const color = settings.repairMarkColor
  switch (settings.repairMark) {
    case 'color': return `::highlight(${REPAIR_HIGHLIGHT}) { color: ${color}; }`
    case 'underline': return `::highlight(${REPAIR_HIGHLIGHT}) { text-decoration-line: underline; text-decoration-color: ${color}; text-decoration-thickness: 2px; }`
    case 'background': return `::highlight(${REPAIR_HIGHLIGHT}) { background-color: ${color}40; }`
    default: return ''
  }
}

/** The page's repair highlight, created on first use; null where the browser has no highlight support. */
function repairHighlight(): Highlight | null {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') return null
  let highlight = CSS.highlights.get(REPAIR_HIGHLIGHT)
  if (!highlight) {
    highlight = new Highlight()
    CSS.highlights.set(REPAIR_HIGHLIGHT, highlight)
  }
  return highlight
}

/** Adds the paragraph's marks to the page highlight; the returned function removes them. */
export function markParagraph(paragraph: HTMLElement, marks: RepairRange[]): () => void {
  const node = paragraph.firstChild
  const highlight = marks.length > 0 ? repairHighlight() : null
  if (!highlight || !node || node.nodeType !== Node.TEXT_NODE) return () => undefined
  const length = node.textContent?.length ?? 0
  const ranges = marks.filter(({ end }) => end <= length).map(({ start, end }) => {
    const range = document.createRange()
    range.setStart(node, start)
    range.setEnd(node, end)
    return range
  })
  for (const range of ranges) highlight.add(range)
  return () => { for (const range of ranges) highlight.delete(range) }
}

/**
 * Splits the runs a revalidation reports. Chapters just rewritten (`updated`) or still
 * waiting for the reader to load their newer text (`pending`) show older text than the
 * runs refer to, so their runs wait for that text.
 */
export function routeServedRepairs(
  repairs: Record<number, RepairRange[]>,
  updated: Set<number>,
  pending: Set<number>,
): { shown: Record<number, RepairRange[]>; withNewer: Record<number, RepairRange[]> } {
  const shown: Record<number, RepairRange[]> = {}
  const withNewer: Record<number, RepairRange[]> = {}
  for (const [key, runs] of Object.entries(repairs)) {
    const index = Number(key)
    if (updated.has(index) || pending.has(index)) withNewer[index] = runs
    else shown[index] = runs
  }
  return { shown, withNewer }
}
