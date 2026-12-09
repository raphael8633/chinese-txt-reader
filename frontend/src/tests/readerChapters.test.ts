import { describe, expect, it } from 'vitest'
import { applyContentFilters, buildChapterTextMap, buildTxtDocument, getChapters, getChineseConverter, preserveParagraphs } from '../utils/readerUtils.js'
import { mergeHardWrappedParagraphs } from '../../../shared/src/textParsing.js'
import fixture from '../../../shared/src/__fixtures__/text-parsing-cases.json'

interface ParsingCase {
  name: string
  text: string
  paragraphs: string[]
  chapters: { index: number, title: string }[]
  frontendChapters?: { index: number, title: string }[]
  preserveChapterCount?: number
}

// The splitting and detection themselves are tested in shared/src/textParsing.test.ts;
// this covers what the reader adds: 開頭 for text without headings, the preserve-line-breaks
// mode (phones keep line breaks by default; the shared-progress gate compares chapter counts),
// and the order of Chinese conversion.
const cases: ParsingCase[] = fixture.cases

describe('reader chapters over the shared TXT parsing cases', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const chapters = c.frontendChapters ?? c.chapters
    expect(getChapters(mergeHardWrappedParagraphs(c.text))).toEqual(chapters)
    expect(getChapters(preserveParagraphs(c.text))).toHaveLength(c.preserveChapterCount ?? chapters.length)
  })

  // Chapters are found on the text as stored (the backend's chapters_json does the same);
  // Chinese conversion and content filters apply to each paragraph afterwards.
  const traditional = cases.find((item) => item.name === 'traditional 節 headings are chapters')
  it('keeps the case the conversion test depends on, and OpenCC still writes 节', () => {
    expect(traditional).toBeDefined()
    expect(getChineseConverter('simplified')(traditional!.text)).toContain('第一节')
  })
  it('finds the same chapters after simplified conversion, with converted titles', () => {
    const toSimplified = getChineseConverter('simplified')
    const document = buildTxtDocument(traditional!.text, toSimplified, true)
    expect(document.chapters.map(chapter => chapter.index)).toEqual(traditional!.chapters.map(chapter => chapter.index))
    expect(document.chapters.map(chapter => chapter.title)).toEqual(traditional!.chapters.map(chapter => toSimplified(chapter.title)))
    expect(document.paragraphs).toEqual(traditional!.paragraphs.map(toSimplified))
  })
})

describe('buildTxtDocument', () => {
  const toTraditional = getChineseConverter('traditional')

  it('does not turn a simplified 第X节 prose line into a chapter under traditional conversion', () => {
    const text = '第一章 开学\n\n第一节课间的时候她来到教室。\n\n第二章 放学\n\n内容'
    const document = buildTxtDocument(text, toTraditional, true)
    expect(document.chapters).toEqual([{ index: 0, title: '第一章 開學' }, { index: 2, title: '第二章 放學' }])
    expect(document.paragraphs[1]).toBe('第一節課間的時候她來到教室。')
  })

  it('formats heading paragraphs before converting them', () => {
    const document = buildTxtDocument('第一節開始\n\n內文', getChineseConverter('simplified'), true)
    expect(document.paragraphs[0]).toBe('第一节 开始')
  })

  it('keeps chapters when a content filter removes a heading or whole paragraphs, and drops emptied body paragraphs', () => {
    const text = '第一章 開始\n\n廣告\n\n內文一\n\n第二章 繼續\n\n內文二'
    const document = buildTxtDocument(text, value => applyContentFilters(value, ['廣告', '繼續']), true)
    expect(document.paragraphs).toEqual(['第一章 開始', '內文一', '第二章 ', '內文二'])
    expect(document.chapters).toEqual([{ index: 0, title: '第一章 開始' }, { index: 2, title: '第二章 ' }])
  })

  it('does not split a hard-wrapped paragraph where a filter removed a whole line', () => {
    const document = buildTxtDocument('他走了\n廣告\n進來。', value => applyContentFilters(value, ['廣告']), true)
    expect(document.paragraphs).toEqual(['他走了進來。'])
  })

  it('opens text without headings at 開頭', () => {
    expect(buildTxtDocument('一\n\n二', value => value, true).chapters).toEqual([{ index: 0, title: '開頭' }])
  })

  it('keeps a converted heading longer than the 40-character title out of the chapter body', () => {
    const heading = `第一節${'長'.repeat(50)}`
    const document = buildTxtDocument(`${heading}\n\n內文`, getChineseConverter('simplified'), true)
    const map = buildChapterTextMap(document.chapters, document.paragraphs)
    expect(map.chapters[0]).toMatchObject({ start: 0, bodyStart: 1 })
  })
})
