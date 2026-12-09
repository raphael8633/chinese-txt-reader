// TXT paragraph splitting and chapter detection, used by the backend at upload
// (chapters_json) and by the reader. Shared progress stores chapters by ordinal,
// so both must see the same chapters for the same text.

export interface ChapterHeading {
  index: number
  title: string
}

export const chapterPattern = /^(第[一二三四五六七八九十百千萬万零〇兩两\d]+[章回節卷部篇]|Chapter\s+\d+)/i
const chapterTitlePattern = /^(第[一二三四五六七八九十百千萬万零〇兩两\d]+[章回節卷部篇]|Chapter\s+\d+)\s*(.*)$/i
export const dialoguePattern = /^[「『"']/
const indentPattern = /^(?:　| {2})/

/** Blank lines or an indented line open a paragraph; headings and dialogue lines stay standalone. */
export function mergeHardWrappedParagraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .flatMap((block) => {
      const paragraphs: string[] = []
      let pending = ''

      for (const raw of block.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        if (chapterPattern.test(line) || dialoguePattern.test(line)) {
          if (pending) paragraphs.push(pending)
          paragraphs.push(line)
          pending = ''
          continue
        }
        // An indented line opens a new paragraph in hard-wrapped TXT.
        if (indentPattern.test(raw)) {
          if (pending) paragraphs.push(pending)
          pending = line
          continue
        }
        pending = pending ? `${pending}${line}` : line
      }

      if (pending) paragraphs.push(pending)
      return paragraphs
    })
}

export function formatChapterTitle(text: string): string {
  const match = text.trim().match(chapterTitlePattern)
  if (!match) return text
  const name = match[2]?.trim()
  return name ? `${match[1]} ${name}` : match[1]
}

/** Paragraphs that open a chapter, with the heading normalised and cut at 40 characters; [] when none. */
export function detectChapters(paragraphs: string[]): ChapterHeading[] {
  return paragraphs
    .map((paragraph, index) => ({ index, title: formatChapterTitle(paragraph.trim()).slice(0, 40) }))
    .filter((chapter) => chapterPattern.test(chapter.title))
}
