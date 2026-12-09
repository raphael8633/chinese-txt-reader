import type { ChapterHeading } from '../../../shared/src/textParsing.js'

/** chapters_json as stored at upload; malformed entries are skipped. */
export function parseChaptersJson(json: string): ChapterHeading[] {
  try {
    const chapters = JSON.parse(json) as unknown
    if (!Array.isArray(chapters)) return []
    return chapters.flatMap((chapter) => {
      if (
        typeof chapter === 'object'
        && chapter !== null
        && typeof (chapter as ChapterHeading).index === 'number'
        && typeof (chapter as ChapterHeading).title === 'string'
      ) {
        return [{
          index: (chapter as ChapterHeading).index,
          title: (chapter as ChapterHeading).title,
        }]
      }
      return []
    })
  } catch {
    return []
  }
}
