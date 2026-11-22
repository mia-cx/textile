import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The built binary, which is also what ships: `pnpm check` builds before testing. Through tsx,
 * transpiling the server on a loaded machine took most of the test's timeout before it said a word.
 */
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))

/** Inside each test's 20-second timeout, so a stuck server fails its test instead of outliving it. */
const CHILD_DEADLINE_MS = 15_000

interface Captured {
  readonly stdoutLines: ReadonlyArray<string>
  readonly stderr: string
  readonly exitCode: number | null
}

/**
 * Run the real binary as a subprocess, feed it JSON-RPC on stdin, and capture both streams until it
 * exits. The server holds its scope open deliberately, so once `done` holds for what it has
 * written, the test ends it with SIGTERM.
 *
 * Nothing short of a subprocess proves this: an in-process test shares the parent's stdout and
 * would never notice a stray write. `args` replaces the binary, for testing this harness itself.
 */
const runServer = (
  stdin: string,
  env: Record<string, string>,
  done: (output: { readonly stdout: string; readonly stderr: string }) => boolean = () => false,
  { args = [BIN], deadlineMs = CHILD_DEADLINE_MS } = {},
): Promise<Captured> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    const check = () => {
      if (child.killed || !done({ stdout, stderr })) return
      child.kill('SIGTERM')
    }
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString()
      check()
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString()
      check()
    })

    child.stdin.write(stdin)
    // A server that never answers, or ignores SIGTERM, is killed rather than left running, and
    // the run fails: its killed exit would otherwise pass for a non-zero one.
    let overran = false
    const deadline = setTimeout(() => {
      overran = true
      child.kill('SIGKILL')
    }, deadlineMs)

    // 'close' rather than 'exit': stdio streams flush after the process exits, and a startup
    // failure's stderr arrives in that window.
    child.on('close', (exitCode) => {
      clearTimeout(deadline)
      if (overran) {
        return reject(new Error(`The server was still running after ${deadlineMs} ms: ${stderr}`))
      }
      resolve({
        stdoutLines: stdout.split('\n').filter((l) => l.trim().length > 0),
        stderr,
        exitCode,
      })
    })
  })

/** The server is ready and has written its whole answer to `tools/list`, request 2. */
const answeredToolsList = ({ stdout, stderr }: { stdout: string; stderr: string }) =>
  stderr.includes('discord-mcp ready on stdio') &&
  stdout.split('\n').some((line) => {
    try {
      return (JSON.parse(line) as { id?: number }).id === 2
    } catch {
      // A line still arriving.
      return false
    }
  })

const initialize = `${JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'purity-test', version: '0.0.0' },
  },
})}\n`

const listTools = `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`

describe('stdio purity', () => {
  it('writes only JSON-RPC to stdout and every log to stderr', async () => {
    const { stdoutLines, stderr } = await runServer(
      initialize + listTools,
      {
        DISCORD_TOKEN: 'test-token-not-used-without-a-call',
        MCP_TRANSPORT: 'stdio',
      },
      answeredToolsList,
    )

    expect(stdoutLines.length).toBeGreaterThan(0)

    // The load-bearing assertion: one console.log anywhere in the process corrupts the stream
    // for every subsequent message, and the failure is opaque from the client's side.
    for (const line of stdoutLines) {
      expect(() => JSON.parse(line) as unknown).not.toThrow()
      expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc).toBe('2.0')
    }

    // The readiness log must exist, and must be on the other stream.
    expect(stderr).toContain('discord-mcp ready on stdio')
    expect(stdoutLines.join('\n')).not.toContain('discord-mcp ready')
  }, 20_000)

  it('advertises the tracer-bullet tool over the real stdio transport', async () => {
    const { stdoutLines } = await runServer(
      initialize + listTools,
      {
        DISCORD_TOKEN: 'test-token-not-used-without-a-call',
        MCP_TRANSPORT: 'stdio',
      },
      answeredToolsList,
    )

    const responses = stdoutLines.map((l) => JSON.parse(l) as { id?: number; result?: unknown })
    const toolsList = responses.find((r) => r.id === 2)?.result as
      | { tools?: Array<{ name: string }> }
      | undefined

    expect(toolsList?.tools?.map((t) => t.name)).toContain('discord_guild_get')
  }, 20_000)

  it('fails at startup naming the offending variable', async () => {
    const { stderr, exitCode, stdoutLines } = await runServer('', {
      DISCORD_TOKEN: 'present-so-the-transport-is-what-fails',
      MCP_TRANSPORT: 'nonsense',
    })

    expect(stderr).toContain('MCP_TRANSPORT')
    expect(exitCode).not.toBe(0)
    // runMain's built-in reporter runs outside the program's own layers, so it would write the
    // failure to stdout. On stdio that corrupts the JSON-RPC stream; bin.ts reports the cause
    // inside the logging layer instead. This assertion is what keeps that fix in place.
    expect(stdoutLines).toEqual([])
  }, 20_000)

  it('fails a run whose server is still going at its deadline, and kills it', async () => {
    const hung = runServer('', {}, () => false, {
      args: ['-e', 'setInterval(() => {}, 1000)'],
      deadlineMs: 200,
    })
    await expect(hung).rejects.toThrow('still running after 200 ms')
  })
})
