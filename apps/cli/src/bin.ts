#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { APPLICATION_ID } from './config.ts'
import { type DeployOptions, deploy } from './deploy.ts'
import { init } from './init.ts'
import { signIn } from './login.ts'
import { rollBack, setSecret, showLogs } from './operate.ts'
import { loginPath, RelayError, SignInError } from './relay.ts'
import { TYPES_DIRECTORY, writeTypes } from './types.ts'

const USAGE = `Usage: textile <command>

  login <MCP URL>   Sign in with Discord through your browser.
    --replace       Replace the login saved on this machine.
    --no-open       Print the sign-in URL without opening it.
    --output PATH   Save the login there, for another machine.

  init <APPLICATION_ID>
                    Start a bot in this folder. Files you have are kept.

  deploy            Publish and enable the workflows in textile.toml.
    --yes           Allow new grants without asking.

  dev               Run the workflows on this computer, against the live events of the
                    dev environment's bot, and load them again when you save.
    --yes           Allow new grants without asking.

  logs [WORKFLOW]   Show recent runs and what they logged.
    --failed        Only runs that failed.

  rollback <WORKFLOW> [REVISION]
                    Enable the revision that ran before, or the one you name.

  secret set <NAME> Set a secret. It asks for the value, or reads it from a pipe.

  types             Write TypeScript types for your editor and tsc.

  --env <NAME>      Act on the bot of this environment in textile.toml, for deploy,
                    dev, logs, rollback, and secret set.
  --version         Print the version of this command.
`

/** A command typed wrong: its message is shown with the usage. */
class UsageError extends Error {}

/** The answer to `question`, or undefined when the person pressed Ctrl-C or Ctrl-D instead. */
const ask = async (question: string, { hidden }: { readonly hidden: boolean }) => {
  // readline echoes what's typed to its output, so a hidden answer goes to one that drops it.
  const output = hidden ? new Writable({ write: (_chunk, _encoding, done) => done() }) : undefined
  if (hidden) process.stderr.write(question)
  const prompt = createInterface({
    input: process.stdin,
    output: output ?? process.stderr,
    terminal: true,
  })
  try {
    return await prompt.question(question)
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) throw error
    if (!hidden) process.stderr.write('\n')
    return undefined
  } finally {
    prompt.close()
    if (hidden) process.stderr.write('\n')
  }
}

const confirm = async (question: string) =>
  /^y(es)?$/i.test((await ask(`${question} (y/N) `, { hidden: false }))?.trim() ?? '')

/**
 * `textile dev` until Ctrl-C. Loaded only when it's asked for: it needs Textile's own packages built,
 * and the other commands run without them.
 */
const develop = async (options: DeployOptions) => {
  const { dev } = await import('./dev.ts').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    throw new RelayError(
      'textile dev needs all of Textile. In the folder you cloned, run npx pnpm install, then npx pnpm build.',
    )
  })
  const stopping = new AbortController()
  // Once, so a second Ctrl-C ends the process even if stopping hangs.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => stopping.abort())
  }
  return dev({ ...options, signal: stopping.signal })
}

/** The value to give secret `name`: typed unseen, or piped in, less the newline a file ends with. */
const readSecret = async (name: string) => {
  const value = process.stdin.isTTY
    ? await ask(`Value of ${name}: `, { hidden: true })
    : (await text(process.stdin)).replace(/\r?\n$/, '')
  if (!value) throw new RelayError(`No value given, so ${name} stays as it was.`)
  return value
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
        failed: { type: 'boolean', default: false },
        env: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

/** Refuse `--env` on a command that acts on no bot. */
const checkEnvironment = (environment: string | undefined, command = '') => {
  if (environment !== undefined && ['login', 'init', 'types'].includes(command)) {
    throw new UsageError(`${command} is the same for every environment, so it takes no --env.`)
  }
}

/** Run the command typed. Resolves whether it did what was asked. */
const run = async () => {
  const { values, positionals } = readArgs()
  const [command, ...rest] = positionals
  const project = {
    directory: process.cwd(),
    environment: values.env,
    print: (line: string) => {
      process.stdout.write(`${line}\n`)
    },
  }
  if (values.help) {
    process.stdout.write(USAGE)
    return true
  }
  if (values.version) {
    const manifest = await readFile(new URL('../package.json', import.meta.url), 'utf8')
    project.print(JSON.parse(manifest).version)
    return true
  }
  checkEnvironment(values.env, command)
  switch (command) {
    case 'login': {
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
    case 'init': {
      const [applicationId] = rest
      if (applicationId === undefined || !APPLICATION_ID.test(applicationId)) {
        throw new UsageError(
          "init needs the Application ID from your bot's page in the Discord Developer Portal.",
        )
      }
      await init(project.directory, applicationId, project.print)
      return true
    }
    case 'deploy':
    case 'dev':
      return (command === 'dev' ? develop : deploy)({
        ...project,
        confirm: process.stdin.isTTY ? confirm : undefined,
        yes: values.yes,
      })
    case 'logs': {
      const [name] = rest
      await showLogs({ ...project, ...(name !== undefined && { name }), failed: values.failed })
      return true
    }
    case 'rollback': {
      const [name, revision] = rest
      if (name === undefined || (revision !== undefined && !/^[1-9]\d*$/.test(revision))) {
        throw new UsageError('rollback needs a workflow, and takes a revision number.')
      }
      await rollBack({
        ...project,
        name,
        revision: revision === undefined ? undefined : Number(revision),
      })
      return true
    }
    case 'secret': {
      const [action, name, ...more] = rest
      if (action !== 'set' || name === undefined) {
        throw new UsageError('Name the secret: textile secret set <NAME>.')
      }
      if (more.length > 0) {
        throw new UsageError(
          'Leave the value out: your shell keeps what you type here. Run textile secret set <NAME>, and it asks.',
        )
      }
      await setSecret({ ...project, name, read: () => readSecret(name) })
      return true
    }
    case 'types':
      await writeTypes(project.directory)
      project.print(`Types written to ${TYPES_DIRECTORY}/.`)
      return true
    default:
      throw new UsageError(command === undefined ? 'Name a command.' : `No command ${command}.`)
  }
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
