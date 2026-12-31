// `discord_script_run` as agents see it: its input, its checks, and its description. Workers-safe:
// where a script compiles and runs is the `run` it's defined with, on a bot host or on Cloudflare.
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { defineTool, ValidationError } from '@textile/core'
import { Effect, Schema } from 'effect'
import { AGENT_NAME, UPLOAD_LIMIT_BYTES } from './broker.ts'
import type { ScriptGrants } from './grants.ts'

const SOURCE_LIMIT_BYTES = 256 * 1024
const DEFAULT_TIMEOUT_SECONDS = 30
const MAX_TIMEOUT_SECONDS = 120

const Names = Schema.optionalKey(Schema.Array(Schema.String))

/** What agent code may do. Unknown names fail before anything runs. */
export const GrantsInput = Schema.Struct({ operations: Names, families: Names, hosts: Names })

/** What a workflow may do: what a script may, and send messages to connected agents. */
export const WorkflowGrantsInput = Schema.Struct({ ...GrantsInput.fields, agents: Names })

const Input = Schema.Struct({
  source: Schema.String,
  grants: GrantsInput,
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS }))),
  ),
})

/** Unknown names in a grant are typos, and a typo would otherwise surface as a denial mid-run. */
export const resolveGrants = (input: typeof WorkflowGrantsInput.Type) =>
  Effect.gen(function* () {
    const catalog = yield* OperationCatalog
    const grants: ScriptGrants = {
      operations: input.operations ?? [],
      families: input.families ?? [],
      hosts: input.hosts ?? [],
      agents: input.agents ?? [],
    }
    const ids = new Set(catalog.all.map((operation) => operation.operationId))
    const families = new Set<string>(catalog.all.map((operation) => operation.family))
    const issues = [
      ...grants.operations
        .filter((id) => !ids.has(id))
        .map(
          (id) => `grants.operations: unknown operation "${id}"; find it with discord_api_search.`,
        ),
      ...grants.families
        .filter((family) => !families.has(family))
        .map((family) => `grants.families: unknown family "${family}".`),
      ...grants.agents
        .filter((name) => !AGENT_NAME.test(name))
        .map(
          (name) =>
            `grants.agents: "${name}" is no agent's name, which takes 1 to 32 lowercase letters, digits, and dashes.`,
        ),
    ]
    if (issues.length === 0) return grants
    return yield* Effect.fail(
      new ValidationError({ message: 'The grants name something unknown.', issues }),
    )
  })

/** A script an agent asked to run, checked: its grants resolved and its source within bounds. */
export interface ScriptRequest {
  readonly source: string
  readonly grants: ScriptGrants
  readonly timeoutMs: number
}

/** `discord_script_run`, running each checked script with `run`. */
export const defineScriptRun = <A, E, R>(run: (script: ScriptRequest) => Effect.Effect<A, E, R>) =>
  defineTool({
    name: 'discord_script_run',
    title: 'Run a discord.js script',
    description: [
      'Run one-off discord.js code as this bot, so many Discord calls cost one tool call.',
      '`source` is a JavaScript or TypeScript module whose default export is `async ({ client }) => result`; `client` is a discord.js Client already logged in as the bot, with REST only and no Gateway. Import only from discord.js and node:*, with no top-level await. The result must be JSON-serializable; console output comes back as logs.',
      'Every request the script makes is checked against `grants`: `operations` lists catalog operation IDs; `families` grants every read and write operation in a family, never a destructive or admin one, which must be listed in `operations`; `hosts` lists hostnames reachable with fetch(). Private, loopback, and link-local addresses are never reachable. A refused call fails in the script with a 403 and is listed under `denied`.',
      `The script is stopped after timeoutSeconds (default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAX_TIMEOUT_SECONDS}). Gateway-only calls such as setPresence are unsupported.`,
      `To send files, attach a Buffer, Uint8Array, Blob, or an http(s) URL on a granted host, which is fetched under the same grants: \`channel.send({ files: [new AttachmentBuilder(buffer, { name: 'a.png' })] })\`. A request's files total at most ${UPLOAD_LIMIT_BYTES / 1024 / 1024} MiB. Local file paths are refused.`,
    ].join('\n\n'),
    toolset: 'api',
    risk: 'destructive',
    scopes: [],
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    input: Input,
    handler: (args: typeof Input.Type) =>
      Effect.gen(function* () {
        const grants = yield* resolveGrants(args.grants)
        if (Buffer.byteLength(args.source) > SOURCE_LIMIT_BYTES) {
          return yield* Effect.fail(
            new ValidationError({
              message: `The source exceeds ${SOURCE_LIMIT_BYTES} bytes.`,
              issues: ['source: split the work across several scripts.'],
            }),
          )
        }
        const timeoutMs = (args.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
        return yield* run({ source: args.source, grants, timeoutMs })
      }),
  })
