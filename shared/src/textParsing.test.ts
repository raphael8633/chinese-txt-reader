import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { detectChapters, formatChapterTitle, mergeHardWrappedParagraphs } from './textParsing.js'

interface ParsingCase { name: string, text: string, paragraphs: string[], chapters: { index: number, title: string }[] }

// The reader's own layer on top of these (frontend/src/tests/readerChapters.test.ts) reads the same cases.
const { cases } = JSON.parse(readFileSync(new URL('./__fixtures__/text-parsing-cases.json', import.meta.url), 'utf-8')) as { cases: ParsingCase[] }

describe('TXT parsing cases', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const paragraphs = mergeHardWrappedParagraphs(c.text)
    expect(paragraphs).toEqual(c.paragraphs)
    expect(detectChapters(paragraphs)).toEqual(c.chapters)
  })
})

describe('mergeHardWrappedParagraphs', () => {
  it('joins consecutive lines within the same block', () => {
    expect(mergeHardWrappedParagraphs('一\n二\n三')).toEqual(['一二三'])
  })

  it('keeps blocks separated by blank lines apart', () => {
    expect(mergeHardWrappedParagraphs('一\n二\n\n三\n四')).toEqual(['一二', '三四'])
  })

  it('keeps chapter headings on their own line even within a block', () => {
    expect(mergeHardWrappedParagraphs('引子\n第一章\n內文一\n內文二'))
      .toEqual(['引子', '第一章', '內文一內文二'])
  })

  it('keeps dialogue lines (「『 etc.) as separate paragraphs', () => {
    expect(mergeHardWrappedParagraphs('「對話」\n旁白一\n旁白二'))
      .toEqual(['「對話」', '旁白一旁白二'])
  })

  it('starts a new paragraph at an indented line', () => {
    const text = '　　第一章 開始\n　　他走了\n進來。\n　　她也來了。'
    expect(mergeHardWrappedParagraphs(text)).toEqual(['第一章 開始', '他走了進來。', '她也來了。'])
    expect(detectChapters(mergeHardWrappedParagraphs(text))).toHaveLength(1)
  })
})

describe('formatChapterTitle', () => {
  it('separates chapter prefix and name with single space', () => {
    expect(formatChapterTitle('第一章開端')).toBe('第一章 開端')
  })

  it('leaves title alone when prefix-only', () => {
    expect(formatChapterTitle('第一章')).toBe('第一章')
  })

  it('returns text as-is when not a chapter heading', () => {
    expect(formatChapterTitle('普通段落')).toBe('普通段落')
  })
})

describe('detectChapters', () => {
  it('detects chapter ordinals written with traditional or simplified two', () => {
    expect(detectChapters(['第兩百章 開始', '正文'])).toEqual([{ index: 0, title: '第兩百章 開始' }])
    expect(detectChapters(['第两百零三章 繼續', '正文'])).toEqual([{ index: 0, title: '第两百零三章 繼續' }])
  })

  it('returns no chapters for text without headings', () => {
    expect(detectChapters(['你好', '世界'])).toEqual([])
  })
})
