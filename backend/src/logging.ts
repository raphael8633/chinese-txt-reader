// Fastify logger options: errors go under `err`, through serializeError. Web
// source errors carry book URLs in their messages; the journal keeps only the
// origin of each URL, so it never holds which book a user was reading. The
// message string of every log call is redacted too, because Fastify logs an
// unhandled error's message as the line's `msg`.

const URL_PATTERN = /(https?:\/\/[^\s/?#"'<>]+)[^\s"'<>]*/gi

export interface SerializedError {
  [key: string]: unknown
  type: string
  message: string
  stack: string
}

export function redactUrls(text: string): string {
  return text.replace(URL_PATTERN, (url, origin: string) => (url === origin || url === `${origin}/` ? url : `${origin}/…`))
}

function redactValue(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === 'string') return redactUrls(value)
  if (value === null || typeof value !== 'object') return value
  if (ancestors.has(value)) return '[Circular]'
  if (value instanceof URL) return redactUrls(value.href)
  if (value instanceof Error) return serializeKnownError(value, ancestors)
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return redactUrls(String(value))
  ancestors.add(value)
  const redacted = Array.isArray(value)
    ? value.map((item) => redactValue(item, ancestors))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item, ancestors)]))
  ancestors.delete(value)
  return redacted
}

function serializeKnownError(error: Error, ancestors: Set<object>): SerializedError {
  ancestors.add(error)
  const serialized: SerializedError = {
    type: error.constructor?.name || error.name,
    message: redactUrls(String(error.message)),
    stack: redactUrls(String(error.stack ?? '')),
  }
  for (const [key, value] of Object.entries(error)) {
    if (!(key in serialized)) serialized[key] = redactValue(value, ancestors)
  }
  if (error.cause !== undefined) serialized.cause = redactValue(error.cause, ancestors)
  if (error instanceof AggregateError) serialized.aggregateErrors = redactValue(error.errors, ancestors)
  ancestors.delete(error)
  return serialized
}

/** Pino `err` serializer; anything thrown can arrive here, not only Errors. */
export function serializeError(error: Error): SerializedError {
  const value: unknown = error
  if (value instanceof Error) return serializeKnownError(value, new Set())
  const redacted = redactValue(value, new Set())
  return { type: typeof value, message: typeof redacted === 'string' ? redacted : String(JSON.stringify(redacted)), stack: '' }
}

export const loggerHooks = {
  logMethod(this: unknown, args: unknown[], method: (...args: unknown[]) => void): void {
    method.apply(this, args.map((arg) => (typeof arg === 'string' ? redactUrls(arg) : arg)))
  },
}
