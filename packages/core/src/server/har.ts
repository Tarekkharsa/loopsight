import { ANSWER_READ_BYTES, answerFrom, fingerprint } from '../answer.js'
import type { LogEntry, SessionInfo } from '../protocol.js'

/**
 * A HAR file is what a browser saves from its Network panel: every request
 * of a page, with its timing, status, headers and often its body. It is the
 * one record of a failure that happened somewhere this tool was not running,
 * such as a deployed site. Read into a session, the same timeline and the
 * same rules apply to it.
 */
export interface HarOptions {
  /** What to call the session: usually the file's name. */
  name?: string
  /**
   * Turns the body of a failed answer into something readable, where a
   * library writes its errors in a format of its own. Each is tried in turn.
   */
  decoders?: ReadonlyArray<(body: string, url: URL) => string | undefined>
}

interface HarHeader {
  name?: string
  value?: string
}

interface HarEntry {
  startedDateTime?: string
  time?: number
  _resourceType?: string
  _error?: string
  request?: { method?: string; url?: string }
  response?: {
    status?: number
    redirectURL?: string
    headers?: Array<HarHeader>
    content?: { mimeType?: string; text?: string; encoding?: string }
    _error?: string
  }
}

const cut = (text: string, chars: number) =>
  text.length <= chars ? text : `${text.slice(0, chars)}…(+${text.length - chars} chars)`

/** Requests the page's code made, and the documents: not images, fonts or styles. */
function fromCode(entry: HarEntry): boolean {
  const kind = entry._resourceType
  if (kind !== undefined) return kind === 'fetch' || kind === 'xhr' || kind === 'document'
  // A browser that does not say what asked: go by what came back.
  const type = entry.response?.content?.mimeType ?? ''
  return /json|html|text\/plain|xml/i.test(type) && !/javascript|css/i.test(type)
}

function bodyOf(entry: HarEntry): string | undefined {
  const content = entry.response?.content
  if (!content || typeof content.text !== 'string' || content.text === '') return undefined
  if (!/json|text|xml|html/i.test(content.mimeType ?? '') && content.mimeType) return undefined
  try {
    const text =
      content.encoding === 'base64'
        ? Buffer.from(content.text.slice(0, ANSWER_READ_BYTES * 2), 'base64').toString('utf8')
        : content.text
    return text.slice(0, ANSWER_READ_BYTES)
  } catch {
    return undefined
  }
}

/**
 * The entries of a HAR file as a session's log. Throws when the text is not
 * a HAR file. Successful answers keep their status and time only; a failed
 * one keeps the start of its body and who answered, as a live page does.
 */
export function entriesFromHar(
  text: string,
  options: HarOptions = {},
): { info: SessionInfo; entries: Array<Omit<LogEntry, 'n'>>; skipped: number } {
  let parsed: { log?: { entries?: Array<HarEntry>; pages?: Array<{ title?: string }> } }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Not a HAR file: it is not JSON.')
  }
  const all = parsed?.log?.entries
  if (!Array.isArray(all)) throw new Error('Not a HAR file: it has no `log.entries`.')

  const timed = all
    .map((entry) => ({ entry, started: Date.parse(entry.startedDateTime ?? '') }))
    .filter(({ entry, started }) => Number.isFinite(started) && typeof entry.request?.url === 'string')
    .sort((a, b) => a.started - b.started)

  const firstDocument = timed.find(({ entry }) => entry._resourceType === 'document') ?? timed[0]
  let origin = ''
  try {
    origin = firstDocument ? new URL(firstDocument.entry.request!.url!).origin : ''
  } catch {
    origin = ''
  }

  const entries: Array<Omit<LogEntry, 'n'>> = []
  let skipped = 0
  for (const { entry, started } of timed) {
    const status = entry.response?.status ?? 0
    const error = entry._error ?? entry.response?._error
    const failed = status === 0 || error !== undefined
    // Whatever asked for it, a request that failed is worth a line.
    if (!fromCode(entry) && !failed && status < 400) {
      skipped += 1
      continue
    }
    let url: URL
    try {
      url = new URL(entry.request!.url!)
    } catch {
      skipped += 1
      continue
    }
    const method = (entry.request?.method ?? 'GET').toUpperCase()
    const same = url.origin === origin
    const shown = cut((same ? '' : url.origin) + url.pathname + url.search, 300)
    const dur = Math.max(0, Math.round(entry.time ?? 0))
    const header = (name: string) =>
      entry.response?.headers?.find((item) => item.name?.toLowerCase() === name)?.value
    const redirect = status >= 300 && status < 400 && entry.response?.redirectURL
    const isDocument = entry._resourceType === 'document'

    let answer
    if (status >= 400) {
      let body = bodyOf(entry)
      if (body !== undefined) {
        for (const decode of options.decoders ?? []) {
          try {
            const read = decode(body, url)
            if (read !== undefined) {
              body = read
              break
            }
          } catch {
            // Keep the body as it was written.
          }
        }
      }
      answer = answerFrom(header, body)
    }

    const base = {
      t: Math.round(started + dur),
      source: 'network',
      key: url.pathname,
      dur,
    }
    if (redirect) {
      entries.push({
        ...base,
        type: 'redirect',
        summary: `${method} ${shown} → ${status}, the server sent the browser on to ${cut(String(redirect), 300)}`,
        detail: { kind: 'redirect', status, to: String(redirect), id: `${method} ${fingerprint(url.href)}` },
      })
      continue
    }
    entries.push({
      ...base,
      type: failed ? 'failed' : status >= 400 ? 'error' : isDocument ? 'document' : 'ok',
      ...(failed || status >= 400 ? { problem: true as const } : {}),
      summary: isDocument && !failed && status < 400
        ? `GET ${shown} → ${status} (the document)`
        : `${method} ${shown} → ${failed ? cut(error ?? 'no response', 120) : status}`,
      detail: {
        kind: isDocument ? 'document' : (entry._resourceType ?? 'request'),
        ...(failed ? {} : { status }),
        id: `${method} ${fingerprint(url.href)}`,
        ...(answer ? { answer } : {}),
      },
    })
  }

  const startedAt = timed[0]?.started ?? Date.now()
  const name = options.name ?? 'HAR file'
  return {
    info: {
      id: `har-${fingerprint(`${name}\n${startedAt}\n${timed.length}`).replace('.', '')}`,
      url: firstDocument?.entry.request?.url ?? origin,
      title: `${name} (a saved recording, not a live page)`,
      startedAt,
      has: {},
      tools: [],
    },
    entries,
    skipped,
  }
}
