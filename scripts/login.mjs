#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { signIn } from '../apps/cli/src/login.ts'

// Dependency-free OAuth client. Bot tokens never enter the login flow or its output file.
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: 'string' },
    replace: { type: 'boolean', default: false },
    'no-open': { type: 'boolean', default: false },
    help: { type: 'boolean' },
  },
})
const usage =
  'Usage: node scripts/login.mjs https://HOST/mcp [--output PATH] [--replace] [--no-open]\n'
if (values.help) {
  process.stdout.write(usage)
  process.exit(0)
}
if (positionals.length !== 1) {
  process.stderr.write(`Ask your relay operator for its MCP URL.\n${usage}`)
  process.exit(1)
}
await signIn({
  endpoint: positionals[0],
  output: values.output ?? join(homedir(), '.config', 'discord-mcp', 'login.json'),
  replace: values.replace,
  open: !values['no-open'],
  clientName: 'Textile login helper',
})
