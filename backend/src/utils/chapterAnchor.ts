/**
 * A position's in-chapter anchor is both fields or neither: `chapterOffset` (characters
 * into the chapter text) and `chapterProgress` (0–1 through it). Both progress routes
 * accept exactly this shape.
 */
export function isValidChapterAnchor(chapterOffset: unknown, chapterProgress: unknown): boolean {
  if (chapterOffset === undefined && chapterProgress === undefined) return true
  return typeof chapterOffset === 'number' && Number.isSafeInteger(chapterOffset) && chapterOffset >= 0
    && typeof chapterProgress === 'number' && Number.isFinite(chapterProgress)
    && chapterProgress >= 0 && chapterProgress <= 1
}
