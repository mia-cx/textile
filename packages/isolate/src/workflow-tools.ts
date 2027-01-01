import { defineResource, defineTool, ValidationError } from '@textile/core'
import { DiscordRest } from '@textile/discord-api/relay'
import { commandLabel, REVISIONS_KEPT, type WorkflowRevision } from '@textile/storage'
import type { SourceScan } from '@textile/workflow-bundle'
import { Context, Effect, Schema } from 'effect'
import {
  ACTIVITY_API_PREFIX,
  ACTIVITY_BYTES_LIMIT,
  ACTIVITY_CLIENT_SECRET,
  ACTIVITY_FILES_LIMIT,
  ACTIVITY_TOKEN_PATH,
  ACTIVITY_USER_HEADER,
} from './activities.ts'
import { KV_KEY_LIMIT_BYTES, KV_LIMIT_BYTES } from './broker.ts'
import { MIN_SCHEDULE_INTERVAL_MINUTES } from './cron.ts'
import { DATABASE_ROWS_SHOWN } from './dispatch.ts'
import { intentNames, SCHEDULE_EVENT, WORKFLOW_EVENTS } from './events.ts'
import {
  type DeployManager,
  MAX_SCHEDULES,
  MAX_SECRETS,
  RUN_RETENTION_MS,
  SCHEDULES_LISTED,
} from './manage.ts'
import { ROUTE_BODY_LIMIT_BYTES, ROUTE_TIMEOUT_MS, routePath } from './routes.ts'
import { EVENT_TIMEOUT_MS, RUNS_KEPT } from './runs.ts'
import { MAX_PENDING_SCHEDULES, SCHEDULE_PAYLOAD_LIMIT_BYTES } from './schedules.ts'
import { resolveGrants, WorkflowGrantsInput } from './script-tool.ts'
import { SECRET_VALUE_LIMIT_BYTES } from './secrets.ts'

/**
 * The workflows a request's bot has, wherever they're managed, the Discord user whose relay login
 * made this request, and the client grant of the agent that sent it, where the relay keeps them. A
 * deploy from GitHub has its repository and commit instead, and acts as who trusted the repository.
 */
export class Workflows extends Context.Service<
  Workflows,
  {
    readonly host: DeployManager
    readonly actorId: string
    readonly grantId?: string | undefined
    readonly commit?: string | undefined
  }
>()('isolate/Workflows') {}

/** The host and the caller: the bot this request's token belongs to, and the acting human. */
const access = Effect.gen(function* () {
  const { host, actorId, grantId, commit } = yield* Workflows
  const rest = yield* DiscordRest
  const bot = (yield* rest.request({
    method: 'GET',
    route: '/users/@me',
    operationFamily: 'user',
  })) as { readonly id: string }
  const via = commit === undefined ? ('agent' as const) : ('github' as const)
  const caller = { botId: bot.id, botUser: bot, discord: rest, actorId, via, grantId, commit }
  return { host, rest, caller }
})

/** The host's validation errors are the agent's to fix; anything else is a defect. */
const attempt = <A>(run: () => Promise<A>) =>
  Effect.promise(run).pipe(
    Effect.catchDefect((error) =>
      error instanceof ValidationError ? Effect.fail(error) : Effect.die(error),
    ),
  )

const describeRevision = (
  {
    botId,
    name,
    revision,
    events,
    intents,
    route,
    schedules,
    commands,
    grants,
    packages,
    secrets,
    database,
    activity,
  }: WorkflowRevision,
  host: DeployManager,
) => ({
  name,
  revision,
  events,
  intents: intentNames(intents),
  route: route ? routePath(botId, name) : null,
  schedules,
  commands: commands.map(commandLabel),
  grants,
  packages,
  secrets,
  database,
  activity: activity ? host.activityTarget(botId, name) : null,
})

/** How to design a bot that serves many servers and is configured inside Discord. */
export const BUILDING_BOTS_GUIDE = {
  uri: 'discord://guides/building-bots',
  url: 'https://textile.cx/docs/building-bots.md',
} as const

const guide = `${BUILDING_BOTS_GUIDE.uri} (also ${BUILDING_BOTS_GUIDE.url})`

/**
 * The building-bots guide as an MCP resource, its page read by `read`: from the docs on a bot host,
 * or bundled into central's Worker.
 */
export const buildingBotsGuideResource = (read: () => Effect.Effect<string>) =>
  defineResource({
    name: 'building-bots',
    title: 'Building bots',
    description:
      'How to design a workflow bot: per-server settings with defineSettings, one configuration command per feature, serving many servers, where state goes, and limits. Read it before writing a workflow.',
    uri: BUILDING_BOTS_GUIDE.uri,
    mimeType: 'text/markdown',
    read,
  })

/**
 * What the relay tells an agent as it connects, with workflows or without. `acting` says which bot
 * its calls act as.
 */
export const relayInstructions = (
  workflows: boolean,
  acting = 'Every call acts as the bot whose token accompanies this request.',
) =>
  [
    `Discord API relay. Search with discord_api_search, inspect with discord_api_describe, then use the dispatcher matching the operation risk. ${acting} Discord permissions determine access.`,
    ...(workflows
      ? [
          `Before writing a workflow bot, read ${guide}: bots serve many servers, and people configure each feature inside Discord with its own slash command, using defineSettings from 'textile'. Never write server IDs into a workflow.`,
        ]
      : []),
  ].join('\n\n')

/** IDs a warning names before it says how many more it found. */
const IDS_SHOWN = 5

/**
 * Publishing's advice, which never fails it: some IDs, like the bot's home server, belong, and a
 * collector's name may be the workflow's own.
 */
const warningsFor = ({ ids, collectors }: SourceScan) => {
  const more = ids.length > IDS_SHOWN ? ` and ${ids.length - IDS_SHOWN} more` : ''
  return [
    ...(ids.length === 0
      ? []
      : [
          `source: the Discord IDs written into it, ${ids.slice(0, IDS_SHOWN).join(', ')}${more}, tie the workflow to one server. Keep server-specific values in per-server settings, with defineSettings from 'textile'; see ${guide}.`,
        ]),
    ...(collectors.length === 0
      ? []
      : [
          `source: it uses ${collectors.join(', ')}. discord.js's collectors throw in a workflow, since they wait for later events and each event runs in a fresh isolate: handle the later event in its own listener. Ignore this if the name is your own.`,
        ]),
  ]
}

const Name = Schema.String.annotate({ description: 'The workflow name, unique per bot.' })

const PublishInput = Schema.Struct({
  name: Name,
  source: Schema.String,
  grants: WorkflowGrantsInput,
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
    description:
      'npm packages the source imports, by name, with a version, range, or tag from the npm registry. discord.js is provided; leave it out.',
  }),
  lockfile: Schema.optionalKey(Schema.String).annotate({
    description:
      'The contents of a package-lock.json for `dependencies`, to install exactly the versions it pins.',
  }),
  secrets: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: `The names of the bot's secrets the source reads, up to ${MAX_SECRETS}, set with discord_secret_set. It reads no others.`,
  }),
  database: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether the source uses the bot's D1 database, as `db` from 'textile'. Defaults to false.",
  }),
  activity: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Struct({ base64: Schema.String })]),
    ),
  ).annotate({
    description: `A Discord Activity's static files, by path, such as \`index.html\` and \`main.js\`: text as it is, other files as \`{ "base64": "..." }\`. It needs index.html, at most ${ACTIVITY_FILES_LIMIT} files, and ${ACTIVITY_BYTES_LIMIT / 1024 / 1024} MiB in all; paths under \`/api/\` belong to the fetch handler.`,
  }),
})

export const workflowPublish = defineTool({
  name: 'discord_workflow_publish',
  title: 'Publish a workflow',
  description: [
    `Publish discord.js code that runs as this bot on Gateway events, cron schedules, and inbound HTTP requests, even while no agent is connected. Each publish stores the workflow's next immutable revision; it runs only once enabled with discord_workflow_enable. A workflow keeps its ${REVISIONS_KEPT} most recent revisions and the one it runs; publishing past that deletes the oldest, and an older revision goes once it stops running.`,
    `Before writing a bot, read the guide ${guide}: build every feature for many servers, keep server-specific values such as roles and channels in per-server settings people change with the feature's own slash command (\`import { defineSettings } from 'textile'\`), and never write IDs into \`source\`. The result's \`warnings\` lists what to fix, such as hard-coded IDs and collectors; they never fail the publish.`,
    `\`source\` is a module that creates a discord.js Client at the top level and adds listeners, as an ordinary bot does; \`login()\` does nothing. It can listen for ${[...WORKFLOW_EVENTS].join(', ')}, and receives the events its Client's intents cover. No top-level await.`,
    "Import discord.js, textile, node:*, and the npm packages listed in `dependencies`; pass a `lockfile` to pin every version. Packages install without their install scripts and are bundled for the isolate; one that can't run there fails the publish. The result's `packages` lists every version installed.",
    `To run on a schedule, list up to ${MAX_SCHEDULES} five-field cron expressions, in UTC and together at least ${MIN_SCHEDULE_INTERVAL_MINUTES} minutes apart, in the Client's \`schedules\` option, and listen for \`${SCHEDULE_EVENT}\` on that Client: \`new Client({ intents: [], schedules: ['0 9 * * *'] })\`, then \`client.on('${SCHEDULE_EVENT}', async ({ cron, scheduledAt }) => { ... })\`. Each tick runs once. Ticks fire while the bot is offline too, where workflows run on Workers for Platforms. A tick nothing could fire in time runs late, once per schedule; earlier missed ticks are skipped, and \`scheduledAt\` says when it was due.`,
    "To register slash commands and context menus, list them in the Client's `commands` option: `new Client({ intents: [], commands: [shop] })`, each a SlashCommandBuilder, a ContextMenuCommandBuilder, its JSON, or a feature's `command` from defineSettings. Enabling the revision registers them globally, each by name and type, with no grant, and leaves the bot's other commands alone. A command the workflow no longer declares is removed once the new revision runs, and all of them as it is disabled or deleted. Unchanged commands cost no call. One enabled workflow declares a given command. The result's `commands` lists what enabling registers.",
    `To do something later, such as lift a temporary ban or send a reminder, \`import { schedule, unschedule } from 'textile'\` and call \`const id = await schedule(when, handler, payload)\` in a listener or fetch handler. \`when\` is a duration (milliseconds, or '90s', '10m', '2h', '7d'), a Date, or a five-field cron in UTC, which repeats; either way it first fires within 366 days. \`handler\` must be a top-level export, \`export async function lift(payload, { id, scheduledAt }) { ... }\`, since closures end with the run. schedule() checks the handler on every call and throws, storing nothing, when it isn't an export; publishing also fails, naming the handler, where it can prove the mistake, such as an inline function passed to an imported \`schedule\`. The payload is plain data that JSON keeps, at most ${SCHEDULE_PAYLOAD_LIMIT_BYTES / 1024} KiB. Each firing calls the handler once, in a fresh run, within a minute after it falls due; one nothing could fire in time runs late, once. It runs the workflow's enabled revision; a disabled workflow's schedules wait until it is enabled again, and deleting the workflow cancels them. \`await unschedule(id)\` cancels it, resolving whether it was pending. A bot has at most ${MAX_PENDING_SCHEDULES} schedules pending; discord_workflow_list shows them. Timers (setTimeout, setInterval) never outlive the run, and a run that ends with some waiting logs a warning.`,
    `To answer webhooks, default-export a fetch handler: \`export default { async fetch(request) { return new Response('ok') } }\`. Once enabled, every request to \`/workflows/<bot ID>/<name>\` on this relay, or any path below it, runs the handler, which may call Discord through a Client created at the top level. The route is public: anyone may call it, so verify the sender yourself, for example by checking a signature over \`await request.arrayBuffer()\`. Requests carry at most ${ROUTE_BODY_LIMIT_BYTES / 1024 / 1024} MiB. The response keeps only its status, body, and Content-Type, and a body over about 700 KiB fails.`,
    `Each event, tick, or request is a run of its own, an event or tick for at most ${EVENT_TIMEOUT_MS / 1000} seconds and a request for ${ROUTE_TIMEOUT_MS / 1000}. A run evaluates \`source\` and its npm packages afresh, with new Clients, so no variable lasts between runs, and heavy top-level work costs CPU time in each. Never store anything on globalThis, which runs may share.discord.js's collectors, awaitMessages, awaitReactions, awaitMessageComponent, and awaitModalSubmit wait for later events, so they throw: handle the later event in its own listener. Caches start empty, so listeners may receive partial objects (check \`.partial\` and fetch). Without MessageContent, guild messages arrive without content unless they mention the bot. Events of one guild run in order. The bot's own messages are not delivered.`,
    `To remember things between runs, \`import { kv } from 'textile'\`: \`await kv.get(key)\` returns the stored value or undefined, \`await kv.set(key, value)\` stores any JSON value, and \`await kv.delete(key)\` removes it. State belongs to the workflow: it lasts across runs, revisions, and restarts, and goes when the workflow is deleted. Keys and values together take at most ${KV_LIMIT_BYTES / 1024} KiB, and a key at most ${KV_KEY_LIMIT_BYTES} bytes; a set past either throws and stores nothing. Only one guild's non-interaction events run in order: interactions, route requests, direct messages from different channels, and other guilds' events run at the same time, so their writes to one key can interleave and the last one wins. Read console output and failures with discord_workflow_logs.`,
    "For real data, such as balances, ledgers, or anything queried by more than its key, publish with `database: true` and `import { db } from 'textile'`: the bot's D1 database, which every workflow of the bot that declares it shares, through D1's own API (`db.prepare(sql).bind(...).first()`, `.all()`, `.run()`, `.raw()`, `db.batch([...])`, `db.exec(sql)`). `db.batch` runs its statements as one transaction, committed whole or not at all, so check and debit a balance in the same batch: insert the ledger row with its NOT NULL cost from `(SELECT ?3 FROM balances WHERE member = ?1 AND coins >= ?3)`, which fails the batch when the member can't pay, then debit. Two concurrent purchases one balance covers then never both succeed. Use the database only in listeners and fetch handlers, never while the module loads. Create and migrate its tables with discord_database_query. It needs workflows to run on Workers for Platforms.",
    "To use a credential, such as a webhook's shared secret or an API key, never write it in `source`: set it with discord_secret_set, list its name in `secrets`, and read it with `import { secrets } from 'textile'`, then `await secrets.get('NAME')` in a listener or fetch handler. A secret the workflow doesn't declare can't be read, and enabling fails while a declared one is unset.",
    "To let people talk to an agent running on their own computer through the bot, `import { agents } from 'textile'` and call `agents.connect(client, 'name')` at the top level, with the Guilds, GuildMessages, and DirectMessages intents, the `message`, `interaction`, and `webhook` families, and the agent's name in `grants.agents`: `agents: ['name']`. That grant lets the workflow tell a program on that person's computer what to do, so ask them first. It hands direct messages to the bot and messages that mention it to the agent connected by that name, which answers by itself. The person starts the agent with Textile's `scripts/agent.mjs`: https://textile.cx/docs/agents.md. To hand an event of your own to a program connected the same way, call `await agents.deliver('name', event)`, under the same grant, which resolves 'taken', 'refused', 'offline', or 'unconfirmed'. An event's `author`, when it has one, must be the person whose message or interaction the run handles.",
    `To build a Discord Activity, pass its static files in \`activity\` and default-export a fetch handler for its API; it needs workflows to run on Workers for Platforms. The result's \`activity\` is the target of the Developer Portal's root URL mapping (\`/\`). In the Portal, enable Activities and add an OAuth2 redirect (\`https://127.0.0.1\` will do), then set the application's client secret as the bot's secret \`${ACTIVITY_CLIENT_SECRET}\` with discord_secret_set; the name is reserved, so no workflow can declare or read it. Discord's CSP lets the client load only what URL mappings reach: to import the Embedded App SDK without a build, map \`/npm\` to \`cdn.jsdelivr.net/npm\` above \`/\` and import \`/.proxy/npm/@discord/embedded-app-sdk@2.5.0/+esm\`. In the client, after \`discordSdk.commands.authorize(...)\` with the \`identify\` scope, POST \`{ code }\` as JSON to \`/.proxy${ACTIVITY_TOKEN_PATH}\`: Textile trades it with the client secret and answers \`{ access_token }\` for \`discordSdk.commands.authenticate\`. Every other request under \`/.proxy${ACTIVITY_API_PREFIX}\` sends \`Authorization: Bearer <access_token>\`; Textile checks the token with Discord, and only then runs the fetch handler, with the signed-in Discord user's ID in the \`${ACTIVITY_USER_HEADER}\` header and without the token. A request without a valid token gets 401 and runs nothing, and public route requests never carry the header, so the handler can trust it. To open the Activity from a command, answer the interaction with \`interaction.launchActivity()\` (the \`interaction\` family); register a PRIMARY_ENTRY_POINT command (type 4, handler 1 so the workflow answers it), which \`commands\` doesn't take, from a script granted create_application_command; an application has only one, so to edit the default Launch command, also grant list_application_commands and update_application_command.`,
    'Every request the workflow makes is checked against `grants`, as for discord_script_run, attachments included. Answering an interaction (reply, deferReply, editReply, followUp) needs the `interaction` and `webhook` families or those operations, and works only for the interaction being handled. setPresence needs no grant.',
    '`name` is unique per bot: lowercase letters, digits, and dashes. Publishing an existing name adds a revision and leaves the running one in place.',
  ].join('\n\n'),
  toolset: 'api',
  risk: 'destructive',
  scopes: [],
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  input: PublishInput,
  handler: (args: typeof PublishInput.Type) =>
    Effect.gen(function* () {
      const grants = yield* resolveGrants(args.grants)
      const { host, caller } = yield* access
      const revision = yield* attempt(() =>
        host.publish(caller, {
          name: args.name,
          source: args.source,
          grants,
          ...(args.dependencies === undefined ? {} : { dependencies: args.dependencies }),
          ...(args.lockfile === undefined ? {} : { lockfile: args.lockfile }),
          ...(args.secrets === undefined ? {} : { secrets: args.secrets }),
          ...(args.database === undefined ? {} : { database: args.database }),
          ...(args.activity === undefined ? {} : { activity: args.activity }),
        }),
      )
      const scan = yield* Effect.promise(() => host.scanSource(args.source))
      return { ...describeRevision(revision, host), enabled: false, warnings: warningsFor(scan) }
    }),
})

const ListInput = Schema.Struct({})

export const workflowList = defineTool({
  name: 'discord_workflow_list',
  title: 'List workflows',
  description: `List this bot's workflows: each one's latest revision, and the revision it runs with its events, intents, schedules, commands, route, grants, installed packages, and declared secrets. \`scheduled\` counts what its workflows' code scheduled with schedule() and lists the soonest ${SCHEDULES_LISTED}: each one's workflow, ID, handler, cron (null for a one-off), when it is due, and its payload's size in bytes. Payloads aren't shown, since they can carry secrets. \`changes\` lists the bot's 20 most recent changes, newest first: workflows published, enabled, disabled, and deleted; secrets set and deleted; stored values set and deleted; schedules cancelled; database writes, by statement and table; tokens set; and a server's settings changed or reset outside Discord, by feature and server. Each names what it touched, never a value, with the Discord user ID of the human who made it and \`via\`: agent or dashboard, null before sources were recorded.`,
  toolset: 'api',
  risk: 'read',
  scopes: [],
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: ListInput,
  handler: () =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      return yield* attempt(() => host.list(caller.botId))
    }),
})

const EnableInput = Schema.Struct({
  name: Name,
  revision: Schema.optionalKey(
    Schema.Int.annotate({
      description:
        'The revision to run, such as an earlier one to roll back to. Defaults to the latest.',
    }),
  ),
})

export const workflowEnable = defineTool({
  name: 'discord_workflow_enable',
  title: 'Enable a workflow',
  description:
    "Run a workflow revision, the latest by default, on this bot's Gateway events, its schedules, and its route, replacing the revision it ran before. To roll back, enable an earlier revision. Where workflows run on Workers for Platforms, the revision is uploaded first, and when that fails the error says why and the revision it ran before keeps running. The commands the revision declares are registered with Discord before it runs, those that changed only; when Discord refuses one, the error names it and says why, and the revision it ran before keeps running. Commands it no longer declares are removed once it runs. Enabling stops after 80 seconds, its upload included. Enabling the same revision again goes on from wherever a failure left it. The result's `warnings` names commands it dropped that Discord may still show: the revision runs all the same, and Textile tries again with the bot's next change. Schedules start from now. While any workflow is enabled the bot stays online without agent calls. Returns the grants, intents, schedules, and commands the revision runs with, and its route's path when it has a fetch handler: show them to the human you act for. Privileged intents (MessageContent, GuildMembers, GuildPresences) must be turned on in the Discord Developer Portal first.",
  toolset: 'api',
  risk: 'destructive',
  scopes: [],
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  input: EnableInput,
  handler: (args: typeof EnableInput.Type) =>
    Effect.gen(function* () {
      const { host, rest, caller } = yield* access
      const application = (yield* rest.request({
        method: 'GET',
        route: '/applications/@me',
        operationFamily: 'application',
      })) as { readonly flags?: number }
      const revision = yield* attempt(() =>
        host.enable(caller, args.name, args.revision, application.flags ?? 0),
      )
      const { warnings } = revision
      return { ...describeRevision(revision, host), enabled: true, warnings }
    }),
})

const NameInput = Schema.Struct({ name: Name })

export const workflowDisable = defineTool({
  name: 'discord_workflow_disable',
  title: 'Disable a workflow',
  description:
    "Stop running a workflow; its route answers 404, and the commands it declares are removed from Discord. `warnings` names any that may be left, which Textile removes with the bot's next change. Its revisions stay; enable it again to resume. With no workflow enabled, the bot goes offline 24 hours after the last agent call.",
  toolset: 'api',
  risk: 'write',
  scopes: [],
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  input: NameInput,
  handler: (args: typeof NameInput.Type) =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      const { warnings } = yield* attempt(() => host.disable(caller, args.name))
      return { name: args.name, enabled: false, warnings }
    }),
})

export const workflowDelete = defineTool({
  name: 'discord_workflow_delete',
  title: 'Delete a workflow',
  description:
    "Stop a workflow, remove the commands it declares from Discord, and delete every revision of it, its KV state, and its run logs. `warnings` names any command that may be left, which Textile removes with the bot's next change. Its entries in the change log stay. This cannot be undone.",
  toolset: 'api',
  risk: 'destructive',
  scopes: [],
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  input: NameInput,
  handler: (args: typeof NameInput.Type) =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      const { warnings } = yield* attempt(() => host.delete(caller, args.name))
      return { name: args.name, deleted: true, warnings }
    }),
})

const LOGS_LIMIT = 20
const LOGS_LIMIT_MAX = 100

const LogsInput = Schema.Struct({
  name: Schema.optionalKey(Name.annotate({ description: "One workflow's runs. Defaults to all." })),
  failed: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Only runs that threw, timed out, crashed, or never started.',
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: LOGS_LIMIT_MAX })).annotate({
      description: `How many runs to return, newest first. Defaults to ${LOGS_LIMIT}.`,
    }),
  ),
})

export const workflowLogs = defineTool({
  name: 'discord_workflow_logs',
  title: 'Read workflow logs',
  description: [
    `This bot's recent workflow runs, newest first: the workflow and revision, the Gateway event, \`schedule <cron>\` for a tick, or \`HTTP <method>\` for a route request, the outcome (completed, threw, timed_out, crashed, or skipped when it never started), the error, and what it logged with console. Runs stay readable for ${RUN_RETENTION_MS / (24 * 60 * 60 * 1000)} days, up to the newest ${RUNS_KEPT} per workflow.`,
    "A run with `local: true` ran the code on a developer's computer, with `textile dev`, which can differ from the revision it names.",
    'Each run keeps up to 16,384 characters of console output. A run that timed out or crashed keeps none. Bot and interaction tokens, and the secrets a run read, read [redacted] in logs and errors.',
  ].join('\n\n'),
  toolset: 'api',
  risk: 'read',
  scopes: [],
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: LogsInput,
  handler: (args: typeof LogsInput.Type) =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      const runs = yield* attempt(() =>
        host.runs(caller.botId, { ...args, limit: args.limit ?? LOGS_LIMIT }),
      )
      return { runs }
    }),
})

const SecretName = Schema.String.annotate({
  description:
    'The secret name: 1 to 64 uppercase letters, digits, and underscores, not starting with a digit, as in WEBHOOK_SECRET.',
})

const SecretSetInput = Schema.Struct({
  name: SecretName,
  value: Schema.String.annotate({
    description: `The secret value, 1 to ${SECRET_VALUE_LIMIT_BYTES} bytes. No tool returns it.`,
  }),
})

export const secretSet = defineTool({
  name: 'discord_secret_set',
  title: 'Set a workflow secret',
  description: [
    "Store a secret for this bot's workflows, such as a webhook's shared secret or an outside service's API key, replacing any value it had. It is encrypted at rest, and no tool returns it.",
    "A workflow reads only the secrets it declares in discord_workflow_publish's `secrets`, with `import { secrets } from 'textile'`, then `await secrets.get('NAME')` in a listener or fetch handler. Each run reads the current value. The value reads [redacted] in run logs and errors.",
  ].join('\n\n'),
  toolset: 'api',
  risk: 'write',
  scopes: [],
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  input: SecretSetInput,
  handler: (args: typeof SecretSetInput.Type) =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      yield* attempt(() => host.setSecret(caller, args.name, args.value))
      return { name: args.name, set: true }
    }),
})

const SecretNameInput = Schema.Struct({ name: SecretName })

export const secretDelete = defineTool({
  name: 'discord_secret_delete',
  title: 'Delete a workflow secret',
  description:
    "Delete one of this bot's workflow secrets. Enabled workflows that declare it keep running, but `secrets.get` throws for it until it is set again, and no workflow that declares it can be enabled.",
  toolset: 'api',
  risk: 'destructive',
  scopes: [],
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  input: SecretNameInput,
  handler: (args: typeof SecretNameInput.Type) =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      yield* attempt(() => host.deleteSecret(caller, args.name))
      return { name: args.name, deleted: true }
    }),
})

export const secretList = defineTool({
  name: 'discord_secret_list',
  title: 'List workflow secrets',
  description:
    "List this bot's workflow secrets by name, with when each was last set. Values are never shown.",
  toolset: 'api',
  risk: 'read',
  scopes: [],
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: ListInput,
  handler: () =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      const secrets = yield* attempt(() => host.listSecrets(caller.botId))
      return { secrets }
    }),
})

const DatabaseQueryInput = Schema.Struct({
  sql: Schema.String.annotate({
    description:
      'SQLite SQL, as D1 runs it. A read is one SELECT, EXPLAIN, or VALUES statement. Anything else, every PRAGMA included, is a write, which may hold several statements separated by `;` when it takes no `params`, as a migration does.',
  }),
  params: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'Values for the statement\'s `?` placeholders, in order, as strings: D1\'s query API takes no other type. A numeric column stores "100" as the number 100, but an expression such as `SUM(coins) > ?` compares it as text: write `CAST(? AS INTEGER)` there. Write NULL in the SQL itself.',
  }),
  previewToken: Schema.optionalKey(Schema.String).annotate({
    description:
      'The token a call with this same `sql` and `params` returned, to run that write. It works once, within 60 seconds.',
  }),
})

export const databaseQuery = defineTool({
  name: 'discord_database_query',
  title: "Query the bot's database",
  description: [
    `Run SQL against this bot's D1 database, the one every workflow published with \`database: true\` reads and writes as \`db\`. Use it to inspect data, and to create and migrate tables before enabling a workflow that needs them.`,
    `A read runs at once and returns each statement's rows, at most ${DATABASE_ROWS_SHOWN}, with rows read and written, duration in milliseconds, and the database's size in bytes. A write runs nothing at first: it returns a previewToken for exactly that \`sql\` and \`params\`. Show the human you act for the statement and get their agreement, then call again with the same arguments and \`previewToken\` within 60 seconds. The first write creates the bot's database if no workflow has yet.`,
    'D1 limits each database to 10 GB, each statement to 100 KB of SQL and 100 bound parameters, and each query to 30 seconds. The database belongs to the bot, not a workflow: deleting workflows keeps it. It needs workflows to run on Workers for Platforms.',
  ].join('\n\n'),
  toolset: 'api',
  risk: 'destructive',
  scopes: [],
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  input: DatabaseQueryInput,
  handler: (args: typeof DatabaseQueryInput.Type) =>
    Effect.gen(function* () {
      const { host, caller } = yield* access
      const answer = yield* attempt(() => host.queryDatabase(caller, args))
      return answer.ran
        ? answer
        : {
            ...answer,
            note: 'Nothing ran. Show the human you act for this statement, then call discord_database_query again with the same sql and params and this previewToken within 60 seconds.',
          }
    }),
})

export const workflowTools = [
  workflowPublish,
  workflowList,
  workflowEnable,
  workflowDisable,
  workflowDelete,
  workflowLogs,
  secretSet,
  secretDelete,
  secretList,
  databaseQuery,
] as const
