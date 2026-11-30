/**
 * What is kept of an answer the app took as a failure: a short piece of its
 * body and the few headers that say who answered. Used by the page, which
 * reads it from the response, and by the server, which reads it from a HAR
 * file. A successful answer is never read.
 */
export interface Answer {
  /** The start of the body, tidied: markup removed, tokens blanked. */
  body?: string
  headers?: Record<string, string>
}

/**
 * Headers that tell an app's own error from one a proxy or CDN made up, and
 * that name the request for whoever reads the server's log.
 */
export const ANSWER_HEADERS: ReadonlyArray<string> = [
  'content-type',
  'x-request-id',
  'request-id',
  'x-cache',
  'via',
  'server',
  'retry-after',
  'www-authenticate',
]

export const ANSWER_BODY_CHARS = 600
/** Bytes of a body worth reading to fill `ANSWER_BODY_CHARS`. */
export const ANSWER_READ_BYTES = 4096

const JWT = /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g
const LONG_TOKEN = /[A-Za-z0-9+/_-]{40,}={0,2}/g

/** A body as one short line: no markup, no secrets, no runs of space. */
export function tidyBody(text: string, contentType = ''): string {
  let out = text
  if (/html|xml/i.test(contentType) || /^\s*</.test(out)) {
    out = out
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
  }
  out = out.replace(JWT, '[token]').replace(LONG_TOKEN, '[token]').replace(/\s+/g, ' ').trim()
  return out.length <= ANSWER_BODY_CHARS ? out : `${out.slice(0, ANSWER_BODY_CHARS)}…`
}

/** Builds the kept part of an answer from whatever can read its headers. */
export function answerFrom(
  header: (name: string) => string | null | undefined,
  body?: string,
): Answer | undefined {
  const headers: Record<string, string> = {}
  for (const name of ANSWER_HEADERS) {
    let value: string | null | undefined
    try {
      value = header(name)
    } catch {
      value = undefined
    }
    if (typeof value === 'string' && value !== '') headers[name] = value.slice(0, 200)
  }
  const text = body === undefined ? '' : tidyBody(body, headers['content-type'])
  if (text === '' && Object.keys(headers).length === 0) return undefined
  return {
    ...(text !== '' ? { body: text } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  }
}

/** FNV-1a, as hex: enough to tell two URLs apart without keeping them. */
export function fingerprint(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(16)}.${text.length}`
}
