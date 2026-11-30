/**
 * TanStack Start sends a server function's result, and what it threw, in
 * seroval's JSON form: every value a node such as `{"t":1,"s":"text"}`, an
 * object a node with its keys in `p.k` and their values in `p.v`. Read the
 * way it is written, an error is a screen of brackets with its message
 * somewhere inside.
 */
interface Node {
  s?: unknown
  p?: { k?: unknown; v?: unknown }
  a?: unknown
}

function plain(node: unknown, depth = 0): unknown {
  if (node === null || typeof node !== 'object' || depth > 12) return node
  const { p, s, a } = node as Node
  if (p && Array.isArray(p.k) && Array.isArray(p.v)) {
    const values = p.v
    return Object.fromEntries(p.k.map((key, index) => [String(key), plain(values[index], depth + 1)]))
  }
  if (Array.isArray(a)) return a.map((item) => plain(item, depth + 1))
  if (s !== undefined) {
    // A value a plugin wrote, such as an Error class: its fields are inside.
    if (s !== null && typeof s === 'object') {
      const inner = (s as { v?: unknown }).v ?? s
      return plain(inner, depth + 1)
    }
    return s
  }
  return undefined
}

/**
 * The answer of a server function as plain JSON text, or undefined when the
 * body is not in that form. Only the first line is read: a streamed answer
 * puts each later value on a line of its own.
 */
export function readServerFnAnswer(body: string): string | undefined {
  const first = body.trimStart().split('\n', 1)[0] ?? ''
  if (!first.startsWith('{"t":')) return undefined
  try {
    const value = plain(JSON.parse(first))
    if (value === undefined) return undefined
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}
