import iconv from 'iconv-lite'
import jschardet from 'jschardet'

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])
const REPLACEMENT_CHAR = '�'

/**
 * Strict fallbacks tried when jschardet's guess is missing or yields U+FFFD.
 * Big5 comes first: GB18030 maps almost every byte pair, so Big5 bytes decode
 * as GB18030 without U+FFFD (as wrong characters), while GB18030 bytes rarely
 * survive a Big5 decode.
 */
const FALLBACK_ENCODINGS = ['big5', 'gb18030']

export function detectAndConvert(buffer: Buffer): string {
  // 1. Strip UTF-8 BOM if present
  if (buffer.length >= 3 && buffer.subarray(0, 3).equals(UTF8_BOM)) {
    return buffer.subarray(3).toString('utf-8')
  }

  // 2. Try UTF-8; if no replacement chars, return as-is
  const utf8Attempt = buffer.toString('utf-8')
  if (!utf8Attempt.includes(REPLACEMENT_CHAR)) {
    return utf8Attempt
  }

  // 3. jschardet's guess first, then the strict fallbacks; first clean decode wins
  const candidates = [...new Set([detectedEncoding(buffer), ...FALLBACK_ENCODINGS].filter((e): e is string => !!e))]
  let best = { text: utf8Attempt, replacements: countReplacements(utf8Attempt) }
  for (const encoding of candidates) {
    const text = iconv.decode(buffer, encoding)
    const replacements = countReplacements(text)
    if (replacements === 0) return text
    if (replacements < best.replacements) best = { text, replacements }
  }

  // 4. No clean decode (corrupt bytes): keep the decode with the fewest U+FFFD, UTF-8 on ties
  return best.text
}

function countReplacements(text: string): number {
  return text.split(REPLACEMENT_CHAR).length - 1
}

function detectedEncoding(buffer: Buffer): string | null {
  const detected = jschardet.detect(buffer)
  if (!detected?.encoding || detected.confidence <= 0.5) return null
  // iconv's gb2312/gbk tables lack GB18030's four-byte sequences (e.g. 𠮷); gb18030 is their superset.
  if (/^(gb2312|gbk|gb18030)$/i.test(detected.encoding)) return 'gb18030'
  return iconv.encodingExists(detected.encoding) ? detected.encoding : null
}
