import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { stripAdBoilerplate } from './adBoilerplate.js'

interface AdCase { name: string, text: string, paragraphs: string[], unchanged?: boolean }

const { cases } = JSON.parse(readFileSync(new URL('./__fixtures__/ad-boilerplate-cases.json', import.meta.url), 'utf-8')) as { cases: AdCase[] }

const paragraphsOf = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean)

describe('stripAdBoilerplate cases', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const result = stripAdBoilerplate(c.text)
    expect(paragraphsOf(result)).toEqual(c.paragraphs)
    if (c.unchanged) expect(result).toBe(c.text)
  })
})

describe('stripAdBoilerplate', () => {
  it('returns the same string when nothing matches', () => {
    const text = '第一行。\n\n第二行。\n'
    expect(stripAdBoilerplate(text)).toBe(text)
  })

  it('leaves no blank lines before the body when a head ad is removed, so the chapter heading match still sees line one', () => {
    expect(stripAdBoilerplate('天才本站地址：\n\n第1章 開始\n\n正文。')).toBe('第1章 開始\n\n正文。')
  })

  it('handles empty text', () => {
    expect(stripAdBoilerplate('')).toBe('')
  })
})
