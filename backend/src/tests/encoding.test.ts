import { describe, it, expect } from 'vitest'
import iconv from 'iconv-lite'
import { detectAndConvert } from '../utils/encoding.js'

describe('detectAndConvert', () => {
  it('strips UTF-8 BOM and returns UTF-8 text', () => {
    const text = '你好世界'
    const utf8Bytes = Buffer.from(text, 'utf-8')
    const bom = Buffer.from([0xef, 0xbb, 0xbf])
    const withBom = Buffer.concat([bom, utf8Bytes])
    const result = detectAndConvert(withBom)
    expect(result).toBe(text)
  })

  it('returns pure UTF-8 text as-is', () => {
    const text = 'Hello, world! 你好'
    const buf = Buffer.from(text, 'utf-8')
    const result = detectAndConvert(buf)
    expect(result).toBe(text)
  })

  it('correctly decodes Big5 encoded Chinese text', () => {
    const chineseText = '你好世界'
    const big5Buf = iconv.encode(chineseText, 'Big5')
    const result = detectAndConvert(big5Buf)
    // Should decode back to correct Chinese characters
    expect(result).toBe(chineseText)
  })

  // jschardet reports GB2312 here; iconv's gb2312 table has no four-byte
  // sequences, so 𠮷 (U+20BB7) would come back as U+FFFD.
  it('keeps GB18030 four-byte characters in a long GB-encoded novel', () => {
    const text = '第一章 风起\n' + '他走进𠮷野家，点了一碗牛丼。这家店开在街角已经十年了，老板每天早上六点开门。\n'.repeat(20)
    const result = detectAndConvert(iconv.encode(text, 'gb18030'))
    expect(result).toBe(text)
  })

  // jschardet gives no usable guess for this sample, which used to fall back to UTF-8 mojibake.
  it('decodes a short GB18030 sample that jschardet cannot identify', () => {
    const text = '𠮷野家的牛丼很好吃'
    const result = detectAndConvert(iconv.encode(text, 'gb18030'))
    expect(result).toBe(text)
  })

  // Big5 bytes also decode as GB18030 without U+FFFD (as wrong characters), so Big5 must win when both are clean.
  it('decodes traditional Chinese Big5 text as Big5, not as GB18030', () => {
    const text = '她走進吉野家，點了一碗牛丼。這家店開在街角已經十年了。\n'.repeat(10)
    const result = detectAndConvert(iconv.encode(text, 'big5'))
    expect(result).toBe(text)
  })

  it('picks the decode with the fewest U+FFFD when a corrupt byte prevents a clean decode', () => {
    const text = '他走进吉野家，点了一碗牛丼。这家店开在街角已经十年了。\n'.repeat(20)
    const corrupted = Buffer.concat([iconv.encode(text, 'gb18030'), Buffer.from([0xff])])
    const result = detectAndConvert(corrupted)
    expect(result.startsWith(text)).toBe(true)
  })

  it('returns a string without throwing for random bytes (fallback)', () => {
    const randomBytes = Buffer.from([0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0xfe, 0xff])
    expect(() => detectAndConvert(randomBytes)).not.toThrow()
    const result = detectAndConvert(randomBytes)
    expect(typeof result).toBe('string')
  })
})
