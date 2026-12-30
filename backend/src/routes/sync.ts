import { FastifyPluginAsync } from 'fastify'
import type Database from 'better-sqlite3'
import { authHook } from '../auth.js'
import { isValidChapterAnchor } from '../utils/chapterAnchor.js'
import { writeBookProgress } from '../services/sharedProgress.js'

interface SyncPluginOptions {
  db: Database.Database
}

interface ProgressRow {
  position_type: string
  position_value: number
  chapter_offset: number | null
  chapter_progress: number | null
  page_index: number | null
  updated_at: string
}

interface SettingsRow {
  font_size_px: number
  line_height: number
  letter_spacing_px: number
  text_color: string
  background_color: string
  reading_mode: string
  toolbar_side?: string
  hard_wrap_mode?: string
  chinese_conversion?: string
  content_filters_json?: string
  padding_top?: number
  padding_bottom?: number
  annotation_margin_top?: number
  annotation_margin_bottom?: number
  margin_left?: number
  margin_right?: number
  paragraph_spacing?: number
  paragraph_indent?: number
  font_weight?: number
  justify_text?: number
  tap_scroll_percent?: number
  tap_scroll_mode?: string
  repair_mark?: string
  repair_mark_color?: string
}

const DEFAULT_SETTINGS = {
  fontSizePx: 18,
  lineHeight: 1.8,
  letterSpacingPx: 0,
  textColor: '#333333',
  backgroundColor: '#f5f0e8',
  readingMode: 'scroll',
  toolbarSide: 'right',
  hardWrapMode: 'auto',
  chineseConversion: 'none',
  contentFilters: [] as string[],
  paddingTop: 9,
  paddingBottom: 8,
  annotationMarginTop: 20,
  annotationMarginBottom: 0,
  marginLeft: 16,
  marginRight: 16,
  paragraphSpacing: 7,
  paragraphIndent: 1,
  fontWeight: 400,
  justifyText: true,
  tapScrollPercent: 90,
  tapScrollMode: 'allDown',
  repairMark: 'color',
  repairMarkColor: '#d9480f',
}

const REPAIR_MARKS = ['none', 'color', 'underline', 'background']
const HEX_COLOR = /^#[0-9a-f]{6}$/i

export const syncRoutes: FastifyPluginAsync<SyncPluginOptions> = async (app, opts) => {
  const { db } = opts

  // GET /api/books/:id/progress
  app.get('/api/books/:id/progress', { preHandler: authHook }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const userId = req.userId

    const row = db
      .prepare(
        `SELECT position_type, position_value, chapter_offset, chapter_progress, page_index, updated_at
         FROM reading_progress WHERE user_id = ? AND book_id = ?`,
      )
      .get(userId, id) as ProgressRow | undefined

    if (!row) {
      return reply.code(200).send(null)
    }

    return reply.code(200).send({
      positionType: row.position_type,
      positionValue: row.position_value,
      ...(row.chapter_offset === null ? {} : { chapterOffset: row.chapter_offset, chapterProgress: row.chapter_progress }),
      pageIndex: row.page_index,
      updatedAt: row.updated_at,
    })
  })

  // POST /api/books/:id/progress
  app.post('/api/books/:id/progress', { preHandler: authHook }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as { positionType?: unknown; positionValue?: unknown; chapterOffset?: unknown; chapterProgress?: unknown }

    if (typeof body.positionType !== 'string') {
      return reply.code(400).send({ error: 'positionType must be a string' })
    }
    if (typeof body.positionValue !== 'number') {
      return reply.code(400).send({ error: 'positionValue must be a number' })
    }

    const hasAnchor = body.chapterOffset !== undefined || body.chapterProgress !== undefined
    if (!isValidChapterAnchor(body.chapterOffset, body.chapterProgress) || (hasAnchor && (body.positionType !== 'chapter_index'
      || !Number.isSafeInteger(body.positionValue) || body.positionValue < 0))) {
      return reply.code(400).send({ error: 'chapterOffset and chapterProgress must be a valid chapter anchor' })
    }

    const userId = req.userId
    const now = new Date().toISOString()

    // A work member's position lives only in its work (shared-progress); a per-book row
    // would never be read. Refusing keeps the client's row pending for the shared save.
    if (db.prepare('SELECT 1 FROM reading_work_members WHERE user_id = ? AND book_id = ?').get(userId, id)) {
      return reply.code(409).send({ error: 'Book is in a shared work; save through shared-progress' })
    }

    writeBookProgress(db, userId, id, {
      positionType: body.positionType,
      positionValue: body.positionValue,
      chapterProgress: (body.chapterProgress ?? null) as number | null,
      chapterOffset: (body.chapterOffset ?? null) as number | null,
      updatedAt: now,
    })

    return reply.code(200).send({ ok: true })
  })

  // GET /api/settings
  app.get('/api/settings', { preHandler: authHook }, async (req, reply) => {
    const userId = req.userId

    const SELECT_COLS = `font_size_px, line_height, letter_spacing_px, text_color, background_color, reading_mode,
      toolbar_side, hard_wrap_mode, chinese_conversion, content_filters_json,
      padding_top, padding_bottom, annotation_margin_top, annotation_margin_bottom,
      margin_left, margin_right, paragraph_spacing, paragraph_indent, font_weight, justify_text,
      tap_scroll_percent, tap_scroll_mode, repair_mark, repair_mark_color`

    function parseContentFilters(value: string | undefined): string[] {
      if (!value) return DEFAULT_SETTINGS.contentFilters
      try {
        const parsed = JSON.parse(value)
        if (!Array.isArray(parsed)) return DEFAULT_SETTINGS.contentFilters
        return parsed.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean)
      } catch {
        return DEFAULT_SETTINGS.contentFilters
      }
    }

    function rowToSettings(row: SettingsRow) {
      return {
        fontSizePx: row.font_size_px,
        lineHeight: row.line_height,
        letterSpacingPx: row.letter_spacing_px,
        textColor: row.text_color,
        backgroundColor: row.background_color,
        readingMode: row.reading_mode,
        toolbarSide: row.toolbar_side === 'left' ? 'left' : 'right',
        hardWrapMode: row.hard_wrap_mode === 'merge' || row.hard_wrap_mode === 'preserve' ? row.hard_wrap_mode : 'auto',
        chineseConversion: row.chinese_conversion === 'traditional' || row.chinese_conversion === 'simplified' ? row.chinese_conversion : 'none',
        contentFilters: parseContentFilters(row.content_filters_json),
        paddingTop: row.padding_top ?? DEFAULT_SETTINGS.paddingTop,
        paddingBottom: row.padding_bottom ?? DEFAULT_SETTINGS.paddingBottom,
        annotationMarginTop: row.annotation_margin_top ?? DEFAULT_SETTINGS.annotationMarginTop,
        annotationMarginBottom: row.annotation_margin_bottom ?? DEFAULT_SETTINGS.annotationMarginBottom,
        marginLeft: row.margin_left ?? DEFAULT_SETTINGS.marginLeft,
        marginRight: row.margin_right ?? DEFAULT_SETTINGS.marginRight,
        paragraphSpacing: row.paragraph_spacing ?? DEFAULT_SETTINGS.paragraphSpacing,
        paragraphIndent: row.paragraph_indent ?? DEFAULT_SETTINGS.paragraphIndent,
        fontWeight: row.font_weight ?? DEFAULT_SETTINGS.fontWeight,
        justifyText: row.justify_text !== undefined ? Boolean(row.justify_text) : DEFAULT_SETTINGS.justifyText,
        tapScrollPercent: row.tap_scroll_percent ?? DEFAULT_SETTINGS.tapScrollPercent,
        tapScrollMode: row.tap_scroll_mode === 'horizontal' || row.tap_scroll_mode === 'vertical' ? row.tap_scroll_mode : 'allDown',
        repairMark: row.repair_mark && REPAIR_MARKS.includes(row.repair_mark) ? row.repair_mark : DEFAULT_SETTINGS.repairMark,
        repairMarkColor: row.repair_mark_color && HEX_COLOR.test(row.repair_mark_color) ? row.repair_mark_color : DEFAULT_SETTINGS.repairMarkColor,
      }
    }

    const globalRow = db
      .prepare(
        `SELECT ${SELECT_COLS}
         FROM reader_settings WHERE user_id = ? AND book_id = '__global__'`,
      )
      .get(userId) as SettingsRow | undefined

    if (globalRow) {
      return reply.code(200).send(rowToSettings(globalRow))
    }

    return reply.code(200).send(DEFAULT_SETTINGS)
  })

  // POST /api/settings
  app.post('/api/settings', { preHandler: authHook }, async (req, reply) => {
    const body = req.body as {
      bookId?: unknown
      fontSizePx?: unknown
      lineHeight?: unknown
      letterSpacingPx?: unknown
      textColor?: unknown
      backgroundColor?: unknown
      readingMode?: unknown
      toolbarSide?: unknown
      hardWrapMode?: unknown
      chineseConversion?: unknown
      contentFilters?: unknown
      paddingTop?: unknown
      paddingBottom?: unknown
      annotationMarginTop?: unknown
      annotationMarginBottom?: unknown
      marginLeft?: unknown
      marginRight?: unknown
      paragraphSpacing?: unknown
      paragraphIndent?: unknown
      fontWeight?: unknown
      justifyText?: unknown
      tapScrollPercent?: unknown
      tapScrollMode?: unknown
      repairMark?: unknown
      repairMarkColor?: unknown
    }

    // Settings are global only; the row key is '__global__' (SQLite UNIQUE treats NULLs as distinct).
    if (body.bookId !== null && body.bookId !== undefined) {
      return reply.code(400).send({ error: 'bookId must be null: reader settings are global' })
    }

    if (typeof body.fontSizePx !== 'number') {
      return reply.code(400).send({ error: 'fontSizePx must be a number' })
    }
    if (typeof body.lineHeight !== 'number') {
      return reply.code(400).send({ error: 'lineHeight must be a number' })
    }
    if (typeof body.letterSpacingPx !== 'number') {
      return reply.code(400).send({ error: 'letterSpacingPx must be a number' })
    }
    if (typeof body.textColor !== 'string') {
      return reply.code(400).send({ error: 'textColor must be a string' })
    }
    if (typeof body.backgroundColor !== 'string') {
      return reply.code(400).send({ error: 'backgroundColor must be a string' })
    }
    if (typeof body.readingMode !== 'string') {
      return reply.code(400).send({ error: 'readingMode must be a string' })
    }
    if (body.toolbarSide !== undefined && body.toolbarSide !== 'left' && body.toolbarSide !== 'right') {
      return reply.code(400).send({ error: 'toolbarSide must be left or right' })
    }
    if (
      body.hardWrapMode !== undefined
      && body.hardWrapMode !== 'auto'
      && body.hardWrapMode !== 'merge'
      && body.hardWrapMode !== 'preserve'
    ) {
      return reply.code(400).send({ error: 'hardWrapMode must be auto, merge, or preserve' })
    }
    if (
      body.chineseConversion !== undefined
      && body.chineseConversion !== 'none'
      && body.chineseConversion !== 'traditional'
      && body.chineseConversion !== 'simplified'
    ) {
      return reply.code(400).send({ error: 'chineseConversion must be none, traditional, or simplified' })
    }
    if (body.contentFilters !== undefined) {
      if (!Array.isArray(body.contentFilters)) {
        return reply.code(400).send({ error: 'contentFilters must be an array of strings' })
      }
      if (!body.contentFilters.every(item => typeof item === 'string')) {
        return reply.code(400).send({ error: 'contentFilters must be an array of strings' })
      }
    }
    if (body.fontWeight !== undefined) {
      const fw = body.fontWeight
      if (typeof fw !== 'number' || fw < 100 || fw > 900 || fw % 100 !== 0) {
        return reply.code(400).send({ error: 'fontWeight must be a number between 100 and 900 in steps of 100' })
      }
    }
    if (body.justifyText !== undefined && typeof body.justifyText !== 'boolean') {
      return reply.code(400).send({ error: 'justifyText must be a boolean' })
    }
    if (
      body.tapScrollMode !== undefined
      && body.tapScrollMode !== 'allDown'
      && body.tapScrollMode !== 'horizontal'
      && body.tapScrollMode !== 'vertical'
    ) {
      return reply.code(400).send({ error: 'tapScrollMode must be allDown, horizontal, or vertical' })
    }
    if (body.repairMark !== undefined && (typeof body.repairMark !== 'string' || !REPAIR_MARKS.includes(body.repairMark))) {
      return reply.code(400).send({ error: `repairMark must be one of ${REPAIR_MARKS.join(', ')}` })
    }
    if (body.repairMarkColor !== undefined && (typeof body.repairMarkColor !== 'string' || !HEX_COLOR.test(body.repairMarkColor))) {
      return reply.code(400).send({ error: 'repairMarkColor must be a #rrggbb color' })
    }
    const numericFields = ['paddingTop', 'paddingBottom', 'annotationMarginTop', 'annotationMarginBottom', 'marginLeft', 'marginRight', 'paragraphSpacing', 'paragraphIndent', 'tapScrollPercent'] as const
    for (const field of numericFields) {
      if (body[field] !== undefined) {
        const v = Number(body[field])
        if (isNaN(v) || !isFinite(v)) {
          return reply.code(400).send({ error: `${field} must be a finite number` })
        }
      }
    }

    const userId = req.userId

    const toolbarSide = body.toolbarSide === 'left' ? 'left' : 'right'
    const hardWrapMode = body.hardWrapMode === 'merge' || body.hardWrapMode === 'preserve' ? body.hardWrapMode : 'auto'
    const chineseConversion = body.chineseConversion === 'traditional' || body.chineseConversion === 'simplified' ? body.chineseConversion : 'none'
    const contentFilters = Array.isArray(body.contentFilters)
      ? body.contentFilters.map(item => item.trim()).filter(Boolean)
      : DEFAULT_SETTINGS.contentFilters
    const contentFiltersJson = JSON.stringify(contentFilters)
    const paddingTop = body.paddingTop !== undefined ? Number(body.paddingTop) : DEFAULT_SETTINGS.paddingTop
    const paddingBottom = body.paddingBottom !== undefined ? Number(body.paddingBottom) : DEFAULT_SETTINGS.paddingBottom
    const annotationMarginTop = body.annotationMarginTop !== undefined ? Number(body.annotationMarginTop) : DEFAULT_SETTINGS.annotationMarginTop
    const annotationMarginBottom = body.annotationMarginBottom !== undefined ? Number(body.annotationMarginBottom) : DEFAULT_SETTINGS.annotationMarginBottom
    const marginLeft = body.marginLeft !== undefined ? Number(body.marginLeft) : DEFAULT_SETTINGS.marginLeft
    const marginRight = body.marginRight !== undefined ? Number(body.marginRight) : DEFAULT_SETTINGS.marginRight
    const paragraphSpacing = body.paragraphSpacing !== undefined ? Number(body.paragraphSpacing) : DEFAULT_SETTINGS.paragraphSpacing
    const paragraphIndent = body.paragraphIndent !== undefined ? Number(body.paragraphIndent) : DEFAULT_SETTINGS.paragraphIndent
    const fontWeight = body.fontWeight !== undefined ? Number(body.fontWeight) : DEFAULT_SETTINGS.fontWeight
    const justifyText = body.justifyText !== undefined ? (body.justifyText ? 1 : 0) : 1
    const tapScrollPercent = body.tapScrollPercent !== undefined ? Number(body.tapScrollPercent) : DEFAULT_SETTINGS.tapScrollPercent
    const tapScrollMode = body.tapScrollMode === 'horizontal' || body.tapScrollMode === 'vertical' ? body.tapScrollMode : 'allDown'
    const repairMark = typeof body.repairMark === 'string' ? body.repairMark : DEFAULT_SETTINGS.repairMark
    const repairMarkColor = typeof body.repairMarkColor === 'string' ? body.repairMarkColor : DEFAULT_SETTINGS.repairMarkColor

    db.prepare(
      `INSERT INTO reader_settings (
        user_id, book_id, font_size_px, line_height, letter_spacing_px, text_color, background_color, reading_mode,
        toolbar_side, hard_wrap_mode, chinese_conversion, content_filters_json,
        padding_top, padding_bottom, annotation_margin_top, annotation_margin_bottom,
        margin_left, margin_right, paragraph_spacing, paragraph_indent, font_weight, justify_text,
        tap_scroll_percent, tap_scroll_mode, repair_mark, repair_mark_color
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET
         font_size_px = excluded.font_size_px,
         line_height = excluded.line_height,
         letter_spacing_px = excluded.letter_spacing_px,
         text_color = excluded.text_color,
         background_color = excluded.background_color,
         reading_mode = excluded.reading_mode,
         toolbar_side = excluded.toolbar_side,
         hard_wrap_mode = excluded.hard_wrap_mode,
         chinese_conversion = excluded.chinese_conversion,
         content_filters_json = excluded.content_filters_json,
         padding_top = excluded.padding_top,
         padding_bottom = excluded.padding_bottom,
         annotation_margin_top = excluded.annotation_margin_top,
         annotation_margin_bottom = excluded.annotation_margin_bottom,
         margin_left = excluded.margin_left,
         margin_right = excluded.margin_right,
         paragraph_spacing = excluded.paragraph_spacing,
         paragraph_indent = excluded.paragraph_indent,
         font_weight = excluded.font_weight,
         justify_text = excluded.justify_text,
         tap_scroll_percent = excluded.tap_scroll_percent,
         tap_scroll_mode = excluded.tap_scroll_mode,
         repair_mark = excluded.repair_mark,
         repair_mark_color = excluded.repair_mark_color`,
    ).run(
      userId, '__global__',
      body.fontSizePx, body.lineHeight, body.letterSpacingPx, body.textColor, body.backgroundColor, body.readingMode,
      toolbarSide, hardWrapMode, chineseConversion, contentFiltersJson,
      paddingTop, paddingBottom, annotationMarginTop, annotationMarginBottom,
      marginLeft, marginRight, paragraphSpacing, paragraphIndent, fontWeight, justifyText,
      tapScrollPercent, tapScrollMode, repairMark, repairMarkColor,
    )

    return reply.code(200).send({ ok: true })
  })
}
