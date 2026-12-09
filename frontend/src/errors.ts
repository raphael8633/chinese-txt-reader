// Errors the API layer throws. They live outside api.ts so tests that auto-mock
// '../api.js' (M-001) still get the real classes, and callers tell them apart
// with instanceof.
import type { SharedWork } from './api.js'

export class AuthExpiredError extends Error {
  constructor() {
    super('Session 已過期')
    this.name = 'AuthExpiredError'
  }
}

/** A shared-progress write lost its revision check; `current` is the server's newer state. */
export class SharedProgressStaleError extends Error {
  readonly current: SharedWork | null

  constructor(current: SharedWork | null) {
    super('閱讀進度已在其他地方更新')
    this.name = 'SharedProgressStaleError'
    this.current = current
  }
}

/** A 補章 apply referred to a preview the server no longer holds; preview again. */
export class SupplementPreviewStaleError extends Error {
  constructor() {
    super('預覽已過期，請重新載入')
    this.name = 'SupplementPreviewStaleError'
  }
}

/** A source host is rate limited; retry after `retryAfterMs`. */
export class SourceBusyError extends Error {
  readonly retryAfterMs: number

  constructor(message: string, retryAfterMs: number) {
    super(message)
    this.name = 'SourceBusyError'
    this.retryAfterMs = retryAfterMs
  }
}
