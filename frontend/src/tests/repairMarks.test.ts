import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api.js')

import { applyContentFilters, getChineseConverter, webChapterParagraphs } from '../utils/readerUtils.js'
import { repairMarkCss, repairMarksByParagraph } from '../repairMarks.js'
import type { RepairRange } from '../api.js'

function rangeOf(text: string, run: string): RepairRange {
  const start = text.indexOf(run)
  if (start < 0) throw new Error(`${run} not in text`)
  return { start, end: start + run.length }
}

/** The runs each body paragraph marks, as the reader shows them. */
function markedRuns(
  title: string,
  text: string,
  repairs: RepairRange[],
  transform: (text: string) => string = text => text,
  mergeHardWrap: boolean | 'detect' = false,
): string[][] {
  const shown = webChapterParagraphs(title, text, transform, mergeHardWrap)
  const marks = repairMarksByParagraph(title, text, repairs, transform, mergeHardWrap, shown)
  return shown.map((paragraph, index) => (marks[index] ?? []).map(({ start, end }) => paragraph.slice(start, end)))
}

describe('repairMarksByParagraph', () => {
  it('locates each filled-in run within the paragraph that shows it', () => {
    const text = '　　墨窮扔進二樓小臥室，將其鎖在床上說道。\n\n　　苟爺說是因為人禍。'
    expect(markedRuns('第一章 開始', text, [rangeOf(text, '小臥室，'), rangeOf(text, '人禍')]))
      .toEqual([['小臥室，'], ['人禍']])
  })

  it('follows the text through the chapter heading, ad lines and Chinese conversion', () => {
    const text = '第一章 開始\n\n天才一秒記住本站地址：\n\n墨穷扔进二楼小卧室，将其锁在床上。'
    const toTraditional = getChineseConverter('traditional')
    expect(markedRuns('第一章 開始', text, [rangeOf(text, '小卧室')], toTraditional)).toEqual([['小臥室']])
  })

  it('follows the text through hard-wrap merging and content filters', () => {
    const text = '他推開門走了進\n去，小臥室裡[廣告]\n很暗。'
    const transform = (value: string) => applyContentFilters(value, ['[廣告]'])
    expect(markedRuns('第一章', text, [rangeOf(text, '小臥室')], transform, true)).toEqual([['小臥室']])
  })

  it('marks nothing in a paragraph whose shown text the marks would change', () => {
    // A filter matching across a filled-in run's edge reads differently once the edge is marked.
    const text = '甲乙丙丁戊己庚。\n\n辛壬癸。'
    const transform = (value: string) => applyContentFilters(value, ['丙丁'])
    expect(markedRuns('第一章', text, [rangeOf(text, '丁戊'), rangeOf(text, '壬')], transform)).toEqual([[], ['壬']])
  })

  it('marks nothing when the source text already holds the marker characters', () => {
    const text = '甲乙﷐丙丁戊。'
    expect(markedRuns('第一章', text, [rangeOf(text, '丁')])).toEqual([[]])
  })

  it('returns no marks for a chapter without repairs', () => {
    expect(repairMarksByParagraph('第一章', '甲乙丙。', [], text => text, false, ['甲乙丙。'])).toEqual([])
  })
})

describe('repairMarkCss', () => {
  const settings = { repairMark: 'color', repairMarkColor: '#d9480f' } as const

  it('styles the filled-in text in the chosen color, underline or background', () => {
    expect(repairMarkCss(settings)).toBe('::highlight(raph-repair) { color: #d9480f; }')
    expect(repairMarkCss({ ...settings, repairMark: 'underline' }))
      .toBe('::highlight(raph-repair) { text-decoration-line: underline; text-decoration-color: #d9480f; text-decoration-thickness: 2px; }')
    expect(repairMarkCss({ ...settings, repairMark: 'background' }))
      .toBe('::highlight(raph-repair) { background-color: #d9480f40; }')
  })

  it('styles nothing when marking is off', () => {
    expect(repairMarkCss({ ...settings, repairMark: 'none' })).toBe('')
  })
})

describe('repair highlight registry', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('adds a paragraph\'s ranges while it is shown and drops them when it goes', async () => {
    class FakeHighlight extends Set<Range> {}
    const registry = new Map<string, FakeHighlight>()
    vi.stubGlobal('Highlight', FakeHighlight)
    vi.stubGlobal('CSS', { highlights: registry })
    const { markParagraph } = await import('../repairMarks.js')

    const p = document.createElement('p')
    p.textContent = '墨窮扔進二樓小臥室，將其鎖在床上。'
    const release = markParagraph(p, [{ start: 6, end: 9 }, { start: 14, end: 16 }])

    expect([...registry.get('raph-repair')!].map(range => range.toString())).toEqual(['小臥室', '床上'])
    release()
    expect(registry.get('raph-repair')!.size).toBe(0)
  })

  it('does nothing where the browser has no highlight support', async () => {
    vi.stubGlobal('CSS', {})
    const { markParagraph } = await import('../repairMarks.js')
    const p = document.createElement('p')
    p.textContent = '小臥室'
    expect(() => markParagraph(p, [{ start: 0, end: 3 }])()).not.toThrow()
  })
})

describe('routeServedRepairs', () => {
  it('keeps the runs of a chapter whose newer text waits to be loaded with that text, not the one shown', async () => {
    const { routeServedRepairs } = await import('../repairMarks.js')
    const runs = (start: number) => [{ start, end: start + 1 }]
    expect(routeServedRepairs({ 0: runs(0), 1: runs(1), 2: runs(2), 3: [] }, new Set([1]), new Set([2]))).toEqual({
      shown: { 0: runs(0), 3: [] },
      withNewer: { 1: runs(1), 2: runs(2) },
    })
  })
})
