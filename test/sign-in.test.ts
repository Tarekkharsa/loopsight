// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { recordNetwork, recordPageState, tidyBody } from '@loopsight/core/page'
import { CORE_RULES, Hub, diagnose as run, entriesFromHar, ruleContext, runRules } from '@loopsight/core/server'
import { readServerFnAnswer, startServerSource } from '@loopsight/tanstack-start'
import { PARTS, RULES } from './support.js'
import type { Connection, LogEntry } from '@loopsight/core/server'
import type { PageEntry, PageMessage } from '@loopsight/core/protocol'

/** A server function's error as TanStack Start puts it on the wire. */
const WIRE_ERROR =
  '{"t":10,"i":0,"p":{"k":["error"],"v":[{"t":25,"i":1,"s":{"v":{"t":10,"i":2,"p":{"k":["name","code","details","message"],"v":[{"t":1,"s":"SignedOut"},{"t":0,"s":401},{"t":10,"i":3,"p":{"k":[],"v":[]},"o":0},{"t":1,"s":"Sign in again"}]},"o":0}},"c":"$TSR/t/example:AppError"}]},"o":0}'
const READ_ERROR = '{"error":{"name":"SignedOut","code":401,"details":{},"message":"Sign in again"}}'

const MINUTE = 60_000
const T0 = Date.UTC(2026, 0, 5, 9, 0, 0)

function log() {
  const entries: Array<LogEntry> = []
  const add = (t: number, source: string, type: string, summary: string, extra: Partial<LogEntry> = {}) => {
    entries.push({ n: entries.length + 1, t: T0 + t, source, type, summary, ...extra })
    return add
  }
  return { entries, add }
}

const check = (entries: Array<LogEntry>) =>
  runRules(RULES, [], ruleContext(entries, null)).filter((finding) => finding.rule === 'core/sign-in-refused')

describe('what a failed answer said', () => {
  it('is kept short, with markup and anything token-like taken out', () => {
    expect(tidyBody('{"error":"expired","token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop"}')).toBe(
      '{"error":"expired","token":"[token]"}',
    )
    expect(
      tidyBody('<html><head><style>b{}</style><title>504</title></head><body><h1>Gateway   Time-out</h1></body></html>', 'text/html'),
    ).toBe('504 Gateway Time-out')
    expect(tidyBody('x'.repeat(30) + ' ' + 'word '.repeat(300)).length).toBeLessThanOrEqual(601)
  })

  it('reads a TanStack Start server function error as plain JSON', () => {
    expect(readServerFnAnswer(WIRE_ERROR)).toBe(READ_ERROR)
    expect(readServerFnAnswer('{"message":"plain"}')).toBeUndefined()
    expect(readServerFnAnswer('<html>')).toBeUndefined()
  })
})

describe('the page recorders', () => {
  const stops: Array<() => void> = []
  const realFetch = globalThis.fetch
  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    window.fetch = realFetch
  })

  it('keeps the start of a failed answer and who sent it, and leaves the app its body', async () => {
    window.fetch = (async (input: RequestInfo | URL) =>
      String(input).includes('/ok')
        ? new Response('{"fine":true}', { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response(WIRE_ERROR, {
            status: 401,
            headers: { 'content-type': 'application/json', 'x-request-id': 'req-7', 'x-cache': 'Miss from edge' },
          })) as typeof fetch
    const seen: Array<Omit<PageEntry, 'seq' | 't'>> = []
    const network = recordNetwork((entry) => seen.push(entry))
    stops.push(network.stop)
    stops.push(
      network.annotate((url) =>
        url.pathname.startsWith('/_fn/') ? { key: 'fn', shown: 'fn profile', answer: readServerFnAnswer } : undefined,
      ),
    )

    const refused = await fetch('/_fn/profile')
    // The app reads the whole body after the recorder took its copy.
    expect(await refused.text()).toBe(WIRE_ERROR)
    await fetch('/ok')
    await new Promise((resolve) => setTimeout(resolve, 30))

    const [error] = seen.filter((entry) => entry.type === 'error')
    expect(error!.summary).toBe('GET fn profile → 401')
    expect(error!.detail).toMatchObject({
      status: 401,
      answer: {
        body: READ_ERROR,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req-7', 'x-cache': 'Miss from edge' },
      },
    })
    const [ok] = seen.filter((entry) => entry.type === 'ok')
    expect(ok!.detail).not.toHaveProperty('answer')
  })

  it('can be told to read no answer at all', async () => {
    window.fetch = (async () => new Response('{"no":"entry"}', { status: 500 })) as typeof fetch
    const seen: Array<Omit<PageEntry, 'seq' | 't'>> = []
    const network = recordNetwork((entry) => seen.push(entry), { answers: false })
    stops.push(network.stop)
    await fetch('/broken')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen[0]!.detail).not.toHaveProperty('answer')
  })

  it('says when the tab went away and how long it was gone', () => {
    const seen: Array<Omit<PageEntry, 'seq' | 't'>> = []
    stops.push(recordPageState((entry) => seen.push(entry)))
    const now = Date.now
    let state = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    try {
      let clock = 1_000_000
      Date.now = () => clock
      document.dispatchEvent(new Event('visibilitychange'))
      clock += 47 * MINUTE
      state = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    } finally {
      Date.now = now
      delete (document as unknown as Record<string, unknown>).visibilityState
    }
    expect(seen.map((entry) => [entry.type, entry.summary])).toEqual([
      ['hidden', 'the tab went to the background'],
      ['visible', 'the tab came back to the front after 47 min in the background'],
    ])
    expect(seen[1]!.dur).toBe(47 * MINUTE)
  })
})

describe('core/sign-in-refused', () => {
  it('gathers what was true when working requests started coming back 401', () => {
    const { entries, add } = log()
    add(0, 'network', 'document', 'GET /account → 200 (the document; first byte after 40 ms)', { key: '/account' })
    add(900, 'network', 'ok', 'GET /api/profile → 200', { key: '/api/profile', dur: 80, detail: { status: 200 } })
    add(950, 'network', 'ok', 'GET /api/orders → 200', { key: '/api/orders', dur: 90, detail: { status: 200 } })
    add(2000, 'page', 'hidden', 'the tab went to the background')
    const back = 2000 + 47 * MINUTE
    add(back, 'page', 'visible', 'the tab came back to the front after 47 min in the background', { dur: 47 * MINUTE })
    add(back + 15_200, 'network', 'error', 'GET /api/prices → 504', {
      key: '/api/prices',
      dur: 15_010,
      problem: true,
      detail: { status: 504, answer: { body: '{"error":"timed out"}' } },
    })
    add(back + 15_400, 'network', 'error', 'GET /api/profile → 401', {
      key: '/api/profile',
      dur: 180,
      problem: true,
      detail: { status: 401, answer: { body: READ_ERROR, headers: { 'x-request-id': 'req-7' } } },
    })
    add(back + 15_460, 'network', 'error', 'GET /api/orders → 401', { key: '/api/orders', dur: 150, problem: true, detail: { status: 401 } })
    add(back + 20_500, 'server', 'log', 'WARN renewal refused: no token (for #7)', { detail: { request: 7 } })

    const [finding] = check(entries)
    expect(finding).toMatchObject({
      severity: 'error',
      title: 'The server stopped accepting the sign-in',
      entries: [6, 7, 8, 9],
    })
    expect(finding!.evidence).toEqual([
      '2 requests were answered 401 within 0 s, the first at 09:47:17: GET /api/profile, GET /api/orders',
      `the server said: ${READ_ERROR}`,
      '2 of these had been answered properly earlier on this page, the last time 47 min before',
      'the tab had come back 15 s before, after 47 min in the background',
      'in the same moment: GET /api/prices → 504 after 15010 ms (said: {"error":"timed out"})',
      "the server's own record of it, #9: WARN renewal refused: no token (for #7)",
    ])
  })

  it('says how long the page had been quiet when nothing recorded the tab itself', () => {
    const { entries, add } = log()
    add(0, 'network', 'ok', 'GET /api/profile → 200', { key: '/api/profile', dur: 80, detail: { status: 200 } })
    add(31 * MINUTE, 'network', 'error', 'GET /api/profile → 401', { key: '/api/profile', dur: 100, problem: true, detail: { status: 401 } })
    expect(check(entries)[0]!.evidence).toContain('the page had made no request for 31 min before this')
  })

  it('reads a redirect to a sign-in page as the same thing, and nothing else as it', () => {
    const away = log()
    away.add(0, 'network', 'document', 'GET /login?next=%2Faccount&reason=expired → 200 (the document)', { key: '/login' })
    away.add(-40, 'network', 'redirect', 'GET /account → 307, the server sent the browser on to /login?next=%2Faccount&reason=expired', {
      key: '/account',
      detail: { kind: 'redirect', status: 307, to: '/login?next=%2Faccount&reason=expired' },
    })
    expect(check(away.entries)).toMatchObject([
      { severity: 'warning', title: 'The server sent the browser to a sign-in page instead of the page asked for' },
    ])

    const plain = log()
    plain.add(0, 'network', 'redirect', 'GET /old → 301, the server sent the browser on to /new', {
      key: '/old',
      detail: { kind: 'redirect', status: 301, to: '/new' },
    })
    plain.add(10, 'network', 'error', 'GET /api/thing → 404', { key: '/api/thing', problem: true, detail: { status: 404 } })
    expect(check(plain.entries)).toEqual([])
  })
})

describe('a redirect before the page', () => {
  function page(hub: Hub, id: string) {
    const listeners: Array<(text: string) => void> = []
    const connection: Connection = {
      send: () => {},
      onMessage: (listener) => listeners.push(listener),
      onClose: () => {},
    }
    hub.attach(connection)
    const send = (message: PageMessage) => listeners.forEach((listener) => listener(JSON.stringify(message)))
    send({ kind: 'hello', session: { id, url: 'http://localhost/', title: '', startedAt: 0, has: {}, tools: [] } })
    return send
  }

  it('is put in the log of the page it led to, with its own tag', () => {
    const hub = new Hub()
    const first = hub.tag({ method: 'GET', url: '/account' })
    hub.redirected(first, 307, '/login?next=%2Faccount')
    const second = hub.tag({ method: 'GET', url: '/login?next=%2Faccount' })
    const unrelated = hub.tag({ method: 'GET', url: '/other' })
    hub.redirected(unrelated, 302, '/elsewhere')

    const send = page(hub, 'a')
    send({
      kind: 'entries',
      entries: [{ seq: 1, t: Date.now(), source: 'network', type: 'document', summary: 'GET /login?next=%2Faccount → 200', detail: { tag: second } }],
    })
    const entries = hub.sessions.get('a')!.entries
    expect(entries.map((entry) => [entry.n, entry.type])).toEqual([
      [1, 'document'],
      [2, 'redirect'],
    ])
    expect(entries[1]).toMatchObject({
      summary: 'GET /account → 307, the server sent the browser on to /login?next=%2Faccount',
      detail: { kind: 'redirect', status: 307, tag: first },
    })

    // A second page at the same address does not claim the same redirect.
    const third = hub.tag({ method: 'GET', url: '/login?next=%2Faccount' })
    const again = page(hub, 'b')
    again({
      kind: 'entries',
      entries: [{ seq: 1, t: Date.now(), source: 'network', type: 'document', summary: 'GET /login → 200', detail: { tag: third } }],
    })
    expect(hub.sessions.get('b')!.entries).toHaveLength(1)
  })
})

describe('a HAR file', () => {
  const at = (ms: number) => new Date(T0 + ms).toISOString()
  const har = JSON.stringify({
    log: {
      entries: [
        { startedDateTime: at(0), time: 120, _resourceType: 'document', request: { method: 'GET', url: 'https://shop.example/account' }, response: { status: 200, content: { mimeType: 'text/html' } } },
        { startedDateTime: at(200), time: 30, _resourceType: 'image', request: { method: 'GET', url: 'https://shop.example/logo.png' }, response: { status: 200, content: { mimeType: 'image/png' } } },
        { startedDateTime: at(400), time: 90, _resourceType: 'fetch', request: { method: 'GET', url: 'https://shop.example/_serverFn/abcdef0123456789abcdef' }, response: { status: 200, content: { mimeType: 'application/json', text: '{"secret":"kept out"}' } } },
        {
          startedDateTime: at(40 * MINUTE),
          time: 210,
          _resourceType: 'fetch',
          request: { method: 'GET', url: 'https://shop.example/_serverFn/abcdef0123456789abcdef' },
          response: {
            status: 401,
            headers: [{ name: 'X-Request-Id', value: 'req-9' }, { name: 'Content-Type', value: 'application/json' }],
            content: { mimeType: 'application/json', text: Buffer.from(WIRE_ERROR).toString('base64'), encoding: 'base64' },
          },
        },
        { startedDateTime: at(40 * MINUTE + 50), time: 15_000, _resourceType: 'fetch', request: { method: 'GET', url: 'https://api.example/prices' }, response: { status: 0, _error: 'net::ERR_TIMED_OUT' } },
      ],
    },
  })

  it('becomes a session the same rules read', () => {
    const { info, entries, skipped } = entriesFromHar(har, { name: 'checkout.har', decoders: [startServerSource.answer!] })
    expect(skipped).toBe(1)
    expect(info).toMatchObject({ url: 'https://shop.example/account', title: 'checkout.har (a saved recording, not a live page)' })
    expect(entries.map((entry) => [entry.type, entry.summary])).toEqual([
      ['document', 'GET /account → 200 (the document)'],
      ['ok', 'GET /_serverFn/abcdef0123456789abcdef → 200'],
      ['error', 'GET /_serverFn/abcdef0123456789abcdef → 401'],
      ['failed', 'GET https://api.example/prices → net::ERR_TIMED_OUT'],
    ])
    expect(JSON.stringify(entries)).not.toContain('kept out')
    expect(entries[2]!.detail).toMatchObject({ answer: { body: READ_ERROR, headers: { 'x-request-id': 'req-9' } } })

    const hub = new Hub()
    const session = hub.load(info, entries)
    expect(session.connected).toBe(false)
    const found = run(session.entries, null, 0, PARTS).findings.find((finding) => finding.rule === 'core/sign-in-refused')
    expect(found!.evidence).toEqual([
      '1 request was answered 401, the first at 09:40:00: GET /_serverFn/abcdef0123456789abcdef',
      `the server said: ${READ_ERROR}`,
      '1 of these had been answered properly earlier on this page, the last time 40 min before',
      'the page had made no request for 40 min before this',
    ])
  })

  it('says so when the file is something else', () => {
    expect(() => entriesFromHar('not json')).toThrow(/not JSON/)
    expect(() => entriesFromHar('{"log":{}}')).toThrow(/log\.entries/)
  })
})

it('the rule is one of the core rules', () => {
  expect(CORE_RULES.map((rule) => rule.id)).toContain('core/sign-in-refused')
})
