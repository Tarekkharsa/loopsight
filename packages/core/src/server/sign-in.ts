import { clip, numbers } from './rules.js'
import type { Answer } from '../answer.js'
import type { LogEntry } from '../protocol.js'
import type { Rule } from './rules.js'

interface RequestDetail {
  status?: number
  answer?: Answer
  to?: string
}

const detail = (entry: LogEntry) => (entry.detail ?? {}) as RequestDetail

/** What a failed answer said, in a few words, and who seems to have said it. */
export function said(entry: LogEntry, chars = 160): string {
  const answer = detail(entry).answer
  if (!answer) return ''
  const headers = answer.headers ?? {}
  // A proxy or CDN that answers for the app says so in these.
  const through = [headers['x-cache'], headers.via].filter(Boolean).join(', ')
  const html = /html/i.test(headers['content-type'] ?? '')
  const parts = [
    ...(answer.body ? [`said: ${clip(answer.body, chars)}`] : []),
    ...(through ? [`came through ${clip(through, 80)}`] : []),
    ...(html ? ['an HTML page, so probably not the app\'s own error'] : []),
  ]
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

/** An address that reads as a place to sign in, or says the sign-in ended. */
const SIGN_IN_PAGE = /(?:^|\/)(?:log-?in|sign-?in|signin|auth|sso|session)(?:[/?#]|$)|[?&](?:reason|error)=(?:expired|session|unauthori[sz]ed|signed[-_]?out|timeout)/i

const clock = (t: number) => new Date(t).toISOString().slice(11, 19)

function ago(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 90) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

const withoutOutcome = (summary: string) => summary.replace(/ → [^→]*$/, '')

const BEFORE_MS = 60_000
const QUIET_MS = 5 * 60_000
const JUST_BACK_MS = 5000
/** A refetch on return can sit behind a slow request for a while before it is refused. */
const BACK_WINDOW_MS = 2 * 60_000

/**
 * The server stopped accepting the sign-in: requests that had been working
 * came back 401, or the server sent the browser to a sign-in page instead of
 * the page asked for. The browser cannot do this by itself, so the finding
 * gathers what was true at that moment: how long the tab had been away, what
 * else failed just before, what the server said, and where its own record of
 * the first refusal is.
 */
export const signInRefused: Rule = {
  id: 'core/sign-in-refused',
  check: ({ entries, by }) => {
    const refused = by('network', 'error').filter((entry) => detail(entry).status === 401)
    const sentAway = by('network', 'redirect').filter((entry) =>
      SIGN_IN_PAGE.test(detail(entry).to ?? ''),
    )
    if (refused.length === 0 && sentAway.length === 0) return []

    const first = [...refused, ...sentAway].sort((a, b) => a.t - b.t)[0]!
    const began = first.t - (first.dur ?? 0)
    const evidence: Array<string> = []

    if (refused.length > 0) {
      const within = refused.at(-1)!.t - refused[0]!.t
      const names = [...new Set(refused.map((entry) => clip(withoutOutcome(entry.summary), 80)))]
      evidence.push(
        `${refused.length} ${refused.length === 1 ? 'request was' : 'requests were'} answered 401${refused.length > 1 ? ` within ${ago(within)}` : ''}, the first at ${clock(refused[0]!.t)}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`,
      )
      const spoken = refused.find((entry) => detail(entry).answer?.body)
      if (spoken) evidence.push(`the server${said(spoken, 220).replace(/^ \(|\)$/g, ' ').trimEnd()}`)
      // The same requests answered properly earlier: the sign-in was good, then it was not.
      const keys = new Set(refused.map((entry) => entry.key))
      const worked = by('network', 'ok').filter((entry) => entry.t < began && keys.has(entry.key))
      if (worked.length > 0) {
        evidence.push(
          `${new Set(worked.map((entry) => entry.key)).size} of these had been answered properly earlier on this page, the last time ${ago(began - worked.at(-1)!.t)} before`,
        )
      }
    }
    for (const entry of sentAway.slice(-2)) evidence.push(clip(entry.summary, 220))

    // How long the page had been left alone.
    const back = by('page', 'visible').findLast(
      (entry) => entry.t <= first.t && began - entry.t <= BACK_WINDOW_MS && (entry.dur ?? 0) >= 60_000,
    )
    if (back) {
      const since = began - back.t
      evidence.push(
        since <= JUST_BACK_MS
          ? `the tab had just come back after ${ago(back.dur ?? 0)} in the background`
          : `the tab had come back ${ago(since)} before, after ${ago(back.dur ?? 0)} in the background`,
      )
    } else {
      const earlier = entries.filter(
        (entry) => entry.source === 'network' && entry.t < began && entry.n !== first.n,
      )
      const last = earlier.reduce<LogEntry | undefined>(
        (latest, entry) => (!latest || entry.t > latest.t ? entry : latest),
        undefined,
      )
      if (last && began - last.t >= QUIET_MS) {
        evidence.push(`the page had made no request for ${ago(began - last.t)} before this`)
      }
    }

    // What else went wrong in the same moment: a timeout here is a lead.
    const around = by('network', 'error', 'failed').filter(
      (entry) =>
        detail(entry).status !== 401 &&
        entry.t - (entry.dur ?? 0) <= first.t &&
        first.t - entry.t <= BEFORE_MS &&
        entry.t <= (refused.at(-1)?.t ?? first.t) + 1000,
    )
    for (const entry of around.slice(0, 3)) {
      evidence.push(
        `in the same moment: ${clip(entry.summary, 120)}${entry.dur !== undefined ? ` after ${entry.dur} ms` : ''}${said(entry, 120)}`,
      )
    }

    // Anything another source recorded about the first refused request.
    const records = entries.filter(
      (entry) =>
        entry.source !== 'network' &&
        (entry.detail as { request?: number } | undefined)?.request === first.n,
    )
    // The record that says something went wrong comes before the ones that only ran.
    const bad = (entry: LogEntry) =>
      entry.problem === true || ((entry.detail as { failed?: number } | undefined)?.failed ?? 0) > 0
    records.sort((a, b) => Number(bad(b)) - Number(bad(a)) || a.n - b.n)
    for (const record of records.slice(0, 2)) {
      evidence.push(`the server's own record of it, #${record.n}: ${clip(record.summary, 160)}`)
    }

    return [
      {
        severity: refused.length > 0 ? 'error' : 'warning',
        title:
          refused.length > 0
            ? 'The server stopped accepting the sign-in'
            : 'The server sent the browser to a sign-in page instead of the page asked for',
        entries: numbers([...refused, ...sentAway, ...around, ...records].sort((a, b) => a.n - b.n)),
        evidence,
        hint:
          'The server decided this, not the browser: it checked the sign-in and refused it. If the sign-in should still be good, read what the server did for the first refused request (`server_trace`, or its log by the request id above). A token renewal that failed or timed out points at the renewal; a plain refusal after a long time away is usually the sign-in reaching the end of its life.',
      },
    ]
  },
}
