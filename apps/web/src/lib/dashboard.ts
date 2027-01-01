/** Formatting the dashboard shares between its pages. Times render on the server, so they say UTC. */
import type {
  Change,
  DashboardBot,
  Limit,
  Revision,
  Run,
  ShardState,
  Uses,
  WorkflowSummary,
} from '#lib/server/dashboard.ts'

/** A bot's state: online only while every shard is ready, else what Textile does with it. */
export const stateOf = ({ running, refused, shards = [] }: DashboardBot) => {
  if (refused) return 'refused'
  if (!running) return 'stopped'
  return shards.length > 0 && shards.every((shard) => shard === 'ready') ? 'online' : 'running'
}

const SHARD_STATES: { readonly [state in ShardState]: string } = {
  connecting: 'Connecting',
  ready: 'Ready',
  resuming: 'Resuming',
  disconnected: 'Disconnected',
}

/** A shard's state in words. */
export const shardState = (state: ShardState | null) =>
  state === null ? 'Unknown' : SHARD_STATES[state]

const WHEN = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
})

/** An instant as the dashboard shows it, such as "Dec 11, 16:05 UTC". */
export const when = (iso: string) => `${WHEN.format(new Date(iso))} UTC`

const SECOND_MS = 1000

/** How long a run took, from its two instants: "84 ms" under a second, "2.4 s" above. */
export const took = (from: string, to: string) => {
  const ms = Date.parse(to) - Date.parse(from)
  return ms < SECOND_MS ? `${ms} ms` : `${(ms / SECOND_MS).toFixed(1)} s`
}

/** Who published something: "you", or their Discord user ID. */
export const by = (publisher: string, viewer: string) => (publisher === viewer ? 'you' : publisher)

/** In the address of a bot's page after a workflow was deleted whose commands Discord may still show. */
export const COMMANDS_LEFT = 'commands-left'

/** What a page says to someone whose role on the bot only lets them look. */
export const VIEW_ONLY =
  'You can look at this bot but not change it: its Discord team gives you the Read-only role.'

/** What sets a running workflow off: its events, schedules, and route. */
export const triggers = ({ enabled }: WorkflowSummary) =>
  enabled === null
    ? []
    : [
        ...enabled.events,
        ...enabled.schedules.map((cron) => `cron ${cron}`),
        ...(enabled.route === null ? [] : ['HTTP route']),
      ]

/** A kind of thing, and which of it: a line of a `FactList`. */
export type Fact = readonly [kind: string, listed: string]

/** Each kind that lists anything. */
const facts = (kinds: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) =>
  kinds.flatMap(([kind, listed]): Fact[] =>
    listed.length === 0 ? [] : [[kind, listed.join(', ')]],
  )

const usesOf = ({ grants, secrets, database }: Uses) =>
  [
    ['Families', grants.families],
    ['Operations', grants.operations],
    ['Hosts', grants.hosts],
    ['Agents', grants.agents],
    ['Secrets', secrets],
    ['Database', database ? ['yes'] : []],
  ] as const

/** The most a trusted repository's workflows may use. */
export const limitFacts = (limit: Limit) =>
  facts([...usesOf(limit), ['Public', limit.public ? ['yes'] : []]])

/** What sets a revision off, what it may use, and how the public reaches it. */
export const revisionFacts = (revision: Revision) =>
  facts([
    ['Events', revision.events],
    ['Schedules', revision.schedules],
    ['Commands', revision.commands ?? []],
    ...usesOf(revision),
    [
      'Public',
      [...(revision.route ? ['HTTP route'] : []), ...(revision.activity ? ['Activity'] : [])],
    ],
  ])

/** The operation that registers a command. */
const REGISTERS_COMMANDS = 'create_application_command'

/** Everything a bot's running workflows may use together. */
export const runningLimit = (workflows: ReadonlyArray<WorkflowSummary>): Limit => {
  const running = workflows.flatMap(({ enabled }) => enabled ?? [])
  const all = (of: (uses: Uses) => ReadonlyArray<string>) =>
    [...new Set(running.flatMap(of))].sort()
  return {
    grants: {
      families: all(({ grants }) => grants.families),
      // Registering the commands a workflow declares takes no grant, but a repository's limit has to allow it.
      operations: [
        ...new Set([
          ...all(({ grants }) => grants.operations),
          ...(running.some(({ commands = [] }) => commands.length > 0) ? [REGISTERS_COMMANDS] : []),
        ]),
      ].sort(),
      hosts: all(({ grants }) => grants.hosts),
      agents: all(({ grants }) => grants.agents),
    },
    secrets: all(({ secrets }) => secrets),
    database: running.some(({ database }) => database),
    public: running.some(({ route, activity }) => route !== null || activity !== null),
  }
}

const SHORT_COMMIT = 7
/** A repository and commit as people read it: `octo/bot@c0ffee0`. */
export const shortCommit = (commit: string) => {
  const [repository, sha = ''] = commit.split('@')
  return `${repository}@${sha.slice(0, SHORT_COMMIT)}`
}

/** What each change did, after who did it. A subject is a name, never a value. */
const DID: { readonly [action in Change['action']]: (change: Change) => string } = {
  publish: ({ revision, workflowName }) => `published revision ${revision} of ${workflowName}`,
  enable: ({ revision, workflowName }) => `enabled revision ${revision} of ${workflowName}`,
  disable: ({ workflowName }) => `disabled ${workflowName}`,
  delete: ({ workflowName }) => `deleted ${workflowName}`,
  'set-secret': ({ subject }) => `set secret ${subject}`,
  'delete-secret': ({ subject }) => `deleted secret ${subject}`,
  'set-value': ({ subject, workflowName }) => `set value ${subject} in ${workflowName}`,
  'delete-value': ({ subject, workflowName }) => `deleted value ${subject} in ${workflowName}`,
  'cancel-schedule': ({ subject, workflowName }) =>
    `cancelled a scheduled call to ${subject} in ${workflowName}`,
  'write-database': ({ subject }) => `ran ${subject} in the database`,
  'set-token': () => 'set the token',
  'keep-online': () => 'kept the bot online',
  'go-offline': () => 'let the bot go offline',
  'set-settings': ({ subject }) => `changed the settings of ${subject}`,
  'reset-settings': ({ subject }) => `turned off ${subject}`,
  'trust-repository': ({ subject }) => `let ${subject} deploy`,
  'untrust-repository': ({ subject }) => `stopped ${subject ?? 'a repository'} from deploying`,
  develop: ({ workflowName }) => `started developing ${workflowName} on a computer`,
}

/** What a change of any kind did, saying no more than that it happened, and to which workflow. */
const changed = ({ workflowName }: Change) =>
  workflowName === null ? 'made a change' : `made a change to ${workflowName}`

const FROM = {
  agent: ' through an agent',
  dashboard: ' from the dashboard',
  github: ' from GitHub',
} as const

/**
 * A change in words: "You enabled revision 2 of standup from the dashboard", with a user ID in place of "You", or the
 * repository and commit for a deploy from GitHub.
 */
export const described = (change: Change, viewer: string) => {
  const who = change.commit ? shortCommit(change.commit) : by(change.actorId, viewer)
  const from = change.via === null ? '' : FROM[change.via]
  // Newer code can have recorded a kind of change this site doesn't know, as after a rollback.
  const did: ((change: Change) => string) | undefined = DID[change.action]
  return `${who === 'you' ? 'You' : who} ${(did ?? changed)(change)}${from}`
}

/** The revision a run was of, and that its developer's own code ran in its place when it did. */
export const ranAs = ({ revision, local }: Pick<Run, 'revision' | 'local'>) =>
  local ? `${revision}, local code` : `${revision}`

/** How each run ended, in words; only a run that didn't complete is flagged. */
export const OUTCOMES: { readonly [outcome in Run['outcome']]: string } = {
  completed: 'Completed',
  threw: 'Threw',
  timed_out: 'Timed out',
  crashed: 'Crashed',
  skipped: 'Skipped',
}
