#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { deploy } from './deploy.ts'
import { signIn } from './login.ts'
import { loginPath, RelayError, SignInError } from './relay.ts'
import { TYPES_DIRECTORY, writeTypes } from './types.ts'

const USAGE = `Usage: textile <command>

  login <MCP URL>   Sign in with Discord through your browser.
    --replace       Replace the login saved on this machine.
    --no-open       Print the sign-in URL without opening it.
    --output PATH   Save the login there, for another machine.

  deploy            Publish and enable the workflows in textile.toml.
    --yes           Allow new grants without asking.

  types             Write TypeScript types for your editor and tsc.
`

/** A command typed wrong: its message is shown with the usage. */
class UsageError extends Error {}

/** Ask `question`. Ctrl-C and Ctrl-D, which reject with an AbortError, answer no. */
const confirm = async (question: string) => {
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} (y/N) `)).trim())
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) throw error
    process.stderr.write('\n')
    return false
  } finally {
    prompt.close()
  }
}

const readArgs = () => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        output: { type: 'string' },
        replace: { type: 'boolean', default: false },
        'no-open': { type: 'boolean', default: false },
        yes: { type: 'boolean', short: 'y', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

/** Run the command typed. Resolves whether it did what was asked. */
const run = async () => {
  const { values, positionals } = readArgs()
  const [command, ...rest] = positionals
  if (values.help) {
    process.stdout.write(USAGE)
    return true
  }
  if (command === 'login') {
    const [endpoint] = rest
    if (endpoint === undefined || !URL.canParse(endpoint)) {
      throw new UsageError('login needs the MCP URL. Ask your relay operator for it.')
    }
    await signIn({
      endpoint,
      output: values.output ?? loginPath(),
      replace: values.replace,
      open: !values['no-open'],
      clientName: 'Textile CLI',
    })
    return true
  }
  if (command === 'deploy') {
    return deploy({
      directory: process.cwd(),
      confirm: process.stdin.isTTY ? confirm : undefined,
      yes: values.yes,
      print: (line) => process.stdout.write(`${line}\n`),
    })
  }
  if (command === 'types') {
    await writeTypes(process.cwd())
    process.stdout.write(`Types written to ${TYPES_DIRECTORY}/.\n`)
    return true
  }
  throw new UsageError(command === undefined ? 'Name a command.' : `No command ${command}.`)
}

/** What to tell the person about `error`, or undefined for a fault of the CLI's own. */
const explain = (error: unknown) => {
  if (error instanceof UsageError) return `${error.message}\n\n${USAGE}`
  if (error instanceof SignInError) {
    return 'You need to sign in. Run textile login <MCP URL> --replace.\n'
  }
  if (error instanceof RelayError) return `${error.message}\n`
  // What fetch throws when it can't connect.
  if (error instanceof TypeError && error.message === 'fetch failed') {
    return "Couldn't reach Textile. Check the connection and the MCP URL.\n"
  }
  return undefined
}

try {
  process.exitCode = (await run()) ? 0 : 1
} catch (error) {
  const explained = explain(error)
  if (explained === undefined) throw error
  process.stderr.write(explained)
  process.exitCode = 1
}
