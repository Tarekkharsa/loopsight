#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { collect, diagnose, entriesFromHar } from '@loopsight/core/server'
import { serverSources } from './preset.js'
import { startServer } from './server.js'

const usage = `loopsight [--port <n>] [--size <n>] [--actions] [--origin <url>]...
loopsight har <file.har>

The second form reads a HAR file saved from a browser (Network panel →
"Export HAR") and prints what is wrong in it, for a failure that happened
where loopsight was not running. It starts nothing.

Runs the MCP server without Vite. In the app, call:
  import { connect } from 'loopsight/client'
  connect({ url: 'ws://127.0.0.1:<port>/bridge' })

  --port     Port on 127.0.0.1. Default 4777.
  --size     Events kept per session. Default 1000.
  --actions  Register the tools that change the app.
  --origin   Extra page origin allowed to connect. Repeatable.
`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    size: { type: 'string' },
    actions: { type: 'boolean', default: false },
    origin: { type: 'string', multiple: true },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (values.help) {
  process.stdout.write(usage)
  process.exit(0)
}

if (positionals[0] === 'har') {
  const file = positionals[1]
  if (!file) {
    process.stderr.write('loopsight har <file.har>\n')
    process.exit(1)
  }
  try {
    const sources = serverSources()
    const { entries, skipped } = entriesFromHar(await readFile(file, 'utf8'), {
      name: basename(file),
      decoders: sources.flatMap((source) => (source.answer ? [source.answer] : [])),
    })
    const numbered = entries.map((entry, index) => ({ ...entry, n: index + 1 }))
    const result = diagnose(numbered, null, 0, collect(sources))
    process.stdout.write(
      `${JSON.stringify(
        {
          file,
          entries: numbered.length,
          left_out: skipped,
          ok: result.ok,
          findings: result.findings.map(({ more: _more, subject: _subject, ...finding }) => finding),
        },
        null,
        1,
      )}\n`,
    )
    process.exit(0)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

const number = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    process.stderr.write(`--${name} must be a whole number\n`)
    process.exit(1)
  }
  return parsed
}

const port = number(values.port, 'port')
const size = number(values.size, 'size')

try {
  const server = await startServer({
    ...(port !== undefined ? { port } : {}),
    ...(size !== undefined ? { size } : {}),
    actions: values.actions,
    ...(values.origin ? { origins: values.origin } : {}),
  })
  process.stdout.write(
    `loopsight\n  MCP:    ${server.mcpUrl}\n  Bridge: ${server.bridgeUrl}\n  Actions ${values.actions ? 'on' : 'off'}\n`,
  )
} catch (error) {
  process.stderr.write(
    `Could not start: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exit(1)
}
