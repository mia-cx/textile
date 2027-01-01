// Managing a bot's workflows for its agent: publishing, listing, enabling, secrets, the database,
// and run records. Workers-safe, so central on Cloudflare manages workflows as bot hosts do; what
// differs is passed in: how a revision is bundled and probed, and what follows a change.
import { ValidationError } from '@textile/core'
import type { BodyValidators, DiscordRest } from '@textile/discord-api/relay'
import {
  type ChangeSource,
  commandLabel,
  type EnabledRevision,
  type Feature,
  type PendingSchedule,
  type RecordedWorkflowRun,
  type SecretSummary,
  type Storage,
  termsOf,
  type WorkflowGrants,
  type WorkflowRevision,
} from '@textile/storage'
import {
  type Bundler,
  ScriptBuildError,
  type SourceScan,
  type WorkflowSource,
} from '@textile/workflow-bundle'
import {
  ACTIVITY_CLIENT_SECRET,
  type ActivityInput,
  activityFiles,
  activityTarget,
} from './activities.ts'
import { checkCommands, commandsOf, NEXT_CHANGE, TOOK_TOO_LONG } from './commands.ts'
import { checkScheduleFloor, MIN_SCHEDULE_INTERVAL_MINUTES, parseCron } from './cron.ts'
import {
  type DatabaseAnswer,
  type DatabaseQuery,
  DatabaseRefusal,
  type Dispatch,
  type RetiredWorkers,
  readsOnly,
  writeSummary,
} from './dispatch.ts'
import {
  intentNames,
  KNOWN_INTENTS,
  PRIVILEGED,
  SCHEDULE_EVENT,
  SILENT_EVENTS,
  WORKFLOW_EVENTS,
} from './events.ts'
import type { ScriptOutcome } from './isolate-host.ts'
import { routePath, WORKFLOW_NAME } from './routes.ts'
import { failure } from './runs.ts'
import { SECRET_NAME, SECRET_VALUE_LIMIT_BYTES, type SecretVault } from './secrets.ts'
import { featureOf } from './settings.ts'

export const SOURCE_LIMIT_BYTES = 256 * 1024
const HOUR_MS = 60 * 60 * 1000
/** How long a run's record stays readable. */
export const RUN_RETENTION_MS = 7 * 24 * HOUR_MS
/** Each schedule is searched for its next firing every minute, so a workflow declares few. */
export const MAX_SCHEDULES = 10
/** How many of a bot's pending schedules its workflow listing shows, soonest first. */
export const SCHEDULES_LISTED = 20
/** Each line a run logs is searched for each secret it read, so a workflow declares few. */
export const MAX_SECRETS = 20

const SCHEDULES_HINT =
  "source: list five-field cron expressions, in UTC, in the Client's schedules option, as in new Client({ intents: [], schedules: ['0 9 * * *'] })."

const SECRET_NAME_HINT =
  'Name a secret with 1 to 64 uppercase letters, digits, and underscores, not starting with a digit, as in WEBHOOK_SECRET.'

export const invalid = (message: string, ...issues: ReadonlyArray<string>) =>
  new ValidationError({ message, issues })

/** Who is changing a bot's workflows. */
export interface WorkflowCaller {
  readonly botId: string
  readonly botUser: unknown
  /** Discord as the bot, which registers and removes the commands its workflows declare. */
  readonly discord: DiscordRest['Service']
  /** The Discord user ID of the human whose relay login made the call. */
  readonly actorId: string
  /** Where the call came from, which the bot's change log records with each change. */
  readonly via: ChangeSource
  /** The client grant of the agent that made the call, recorded with a revision it publishes. */
  readonly grantId?: string | undefined
  /** The GitHub repository and commit a deploy came from, recorded with what it publishes and enables. */
  readonly commit?: string | undefined
}

export interface WorkflowListing {
  readonly workflows: ReadonlyArray<{
    readonly name: string
    readonly latestRevision: number
    readonly enabled: {
      readonly revision: number
      readonly events: ReadonlyArray<string>
      readonly intents: ReadonlyArray<string>
      /** The path of its inbound HTTP route, or null when it has no fetch handler. */
      readonly route: string | null
      readonly schedules: ReadonlyArray<string>
      /** The commands it declares, as people know them, such as `/shop`. */
      readonly commands: ReadonlyArray<string>
      readonly grants: WorkflowGrants
      readonly packages: ReadonlyArray<string>
      readonly secrets: ReadonlyArray<string>
      readonly database: boolean
      /** Its Discord Activity's URL mapping target, or null when it carries none. */
      readonly activity: string | null
    } | null
  }>
  /**
   * What the bot's workflows scheduled with `schedule()`: how many are pending, and the soonest,
   * each with its payload's size but never the payload, which can carry a secret.
   */
  readonly scheduled: {
    readonly pending: number
    readonly soonest: ReadonlyArray<PendingSchedule>
  }
  readonly changes: Awaited<ReturnType<Storage['changeLog']>>
}

/** `WorkflowManager` where a listing may name the workflows alone, as for a deploy from GitHub. */
export interface DeployManager extends Omit<WorkflowManager, 'list'> {
  readonly list: (
    botId: string,
  ) => Promise<Pick<WorkflowListing, 'workflows'> & Partial<WorkflowListing>>
}

/**
 * What may be left to do of a change that is done: commands it dropped that Discord may still show,
 * which the bot's next change tries to remove again.
 */
export interface ChangeWarnings {
  readonly warnings: ReadonlyArray<string>
}

/** What an agent does with a bot's workflows, wherever it's served. */
export interface WorkflowManager {
  /**
   * Load the source in an isolate to find its events, intents, schedules, commands, and settings,
   * then store a new revision.
   */
  readonly publish: (
    caller: WorkflowCaller,
    input: {
      readonly name: string
      readonly source: string
      readonly grants: WorkflowGrants
      /** npm packages the source imports, by version, range, or tag. */
      readonly dependencies?: Readonly<Record<string, string>>
      /** A package-lock.json pinning every version `dependencies` installs. */
      readonly lockfile?: string
      /** The names of the bot's secrets its runs may read. */
      readonly secrets?: ReadonlyArray<string>
      /** Whether its runs use the bot's D1 database as `db`. */
      readonly database?: boolean
      /** A Discord Activity's static files, by path. */
      readonly activity?: ActivityInput
    },
  ) => Promise<WorkflowRevision>
  /**
   * Bot `botId`'s Activity of workflow `name`, as the Developer Portal's URL mapping takes it, or
   * null on a relay that serves no Activities.
   */
  readonly activityTarget: (botId: string, name: string) => string | null
  /** What publishing warns about in a source. */
  readonly scanSource: (source: string) => Promise<SourceScan>
  readonly list: (botId: string) => Promise<WorkflowListing>
  /** Seal and store a bot's secret under `name`, replacing any value it had. */
  readonly setSecret: (caller: WorkflowCaller, name: string, value: string) => Promise<void>
  readonly deleteSecret: (caller: WorkflowCaller, name: string) => Promise<void>
  /** A bot's secrets by name and when each was set, never their values. */
  readonly listSecrets: (botId: string) => Promise<ReadonlyArray<SecretSummary>>
  /**
   * Run SQL against the bot's D1 database on the dispatch Worker: a read at once, a write only
   * with the token its preview returned.
   */
  readonly queryDatabase: (
    caller: WorkflowCaller,
    query: Omit<DatabaseQuery, 'botId'>,
  ) => Promise<DatabaseAnswer>
  /**
   * Run a revision, the latest by default, on the bot's events. `applicationFlags` are the bot
   * application's, which decide whether Discord allows its privileged intents. With the dispatch
   * Worker, the revision's user Worker is uploaded first: when that fails, the revision that ran
   * before keeps running. `check` throws to refuse the very revision that would run.
   *
   * The commands it declares are registered next, before it runs: when Discord refuses one, the
   * revision before keeps running too, and enabling it again goes on from there. Commands that no
   * enabled workflow declares are removed once it runs, and it only warns of those that may be left.
   */
  readonly enable: (
    caller: WorkflowCaller,
    name: string,
    revision: number | undefined,
    applicationFlags: number,
    check?: (revision: WorkflowRevision) => Promise<void>,
  ) => Promise<WorkflowRevision & ChangeWarnings>
  /**
   * Stop the workflow, whatever Discord says, then remove the commands no enabled workflow declares,
   * warning of those it declared that may be left.
   */
  readonly disable: (caller: WorkflowCaller, name: string) => Promise<ChangeWarnings>
  /** As `disable`, and delete it with its revisions. */
  readonly delete: (caller: WorkflowCaller, name: string) => Promise<ChangeWarnings>
  /** The bot's most recent unexpired workflow runs, newest first. */
  readonly runs: (
    botId: string,
    query: { readonly name?: string; readonly failed?: boolean; readonly limit: number },
  ) => Promise<ReadonlyArray<RecordedWorkflowRun>>
}

export interface WorkflowManagerOptions {
  readonly storage: Storage
  /** Builds each published revision. */
  readonly bundler: Bundler
  /** Load a bundled revision once, calling nothing, to learn what it listens for. */
  readonly probe: (caller: WorkflowCaller, bundle: string) => Promise<ScriptOutcome>
  /** The catalog's body validators, compiled ahead of time, where code can't be made at run time. */
  readonly validators?: BodyValidators['Service'] | undefined
  /** Run `work` once the bot's changes before it ended, so no two claim one command. */
  readonly inTurn: <A>(botId: string, work: () => Promise<A>) => Promise<A>
  /** Find what publishing warns about in a source. */
  readonly scan: (source: string) => Promise<SourceScan>
  readonly secrets: Pick<SecretVault, 'set' | 'delete' | 'list' | 'sealTerms'>
  /** The dispatch Worker, which serves bots' databases and runs enabled revisions as user Workers. */
  readonly dispatch?: Pick<Dispatch, 'query' | 'deploy' | 'retire'> | undefined
  /** The dispatch Worker's hostname for Discord Activities; only with `dispatch`. */
  readonly activityHost?: string | undefined
  /** Now, in epoch milliseconds. */
  readonly now: () => number
  /** Operator-facing failures. Never receives a token or a secret. */
  readonly log: (message: string) => void
  /**
   * Follows a change to which revisions of the bot run, once storage holds it, such as a bot host
   * pointing its runtime at them.
   */
  readonly changed: (botId: string) => Promise<void>
}

/** Names a revision in operator logs. */
export const labelOf = ({ botId, name, revision }: EnabledRevision) =>
  `Workflow ${name} (revision ${revision}) of bot ${botId}`

/**
 * Check a workflow for what can't run in an isolate, then bundle it with its dependencies. Every
 * failure the agent can fix becomes a validation error.
 */
const buildRevision = async (bundler: Bundler, workflow: WorkflowSource) => {
  try {
    return await bundler(workflow)
  } catch (error) {
    if (error instanceof ScriptBuildError) throw invalid(error.message, ...error.issues)
    throw error
  }
}

/**
 * The cron schedules a revision's clients declare, if there are few, each parses, and together
 * they fire at most every few minutes. The probe has checked that each client hears its own.
 */
const checkSchedules = (declared: ReadonlyArray<unknown>): ReadonlyArray<string> => {
  if (declared.length > MAX_SCHEDULES) {
    throw invalid(`The workflow declares more than ${MAX_SCHEDULES} schedules.`, SCHEDULES_HINT)
  }
  const parsed = declared.map((cron) => {
    if (typeof cron !== 'string') {
      throw invalid(`Schedule ${String(cron)} is not a string.`, SCHEDULES_HINT)
    }
    const schedule = parseCron(cron)
    if ('reason' in schedule) {
      throw invalid(`Schedule "${cron}" is not valid: ${schedule.reason}`, SCHEDULES_HINT)
    }
    return { cron, schedule }
  })
  if (checkScheduleFloor(...parsed.map(({ schedule }) => schedule)) !== undefined) {
    throw invalid(
      `The workflow's schedules fire more often than every ${MIN_SCHEDULE_INTERVAL_MINUTES} minutes.`,
      `${SCHEDULES_HINT} Schedules that fire at the same minute count as 0 minutes apart.`,
    )
  }
  return parsed.map(({ cron }) => cron)
}

/**
 * The features a revision declares, by name. `defineSettings` checked them as the probe loaded it,
 * but the workflow's own code runs beside the probe and could report anything.
 */
const checkSettings = (declared: ReadonlyArray<unknown>): ReadonlyArray<Feature> => {
  try {
    const features = declared.map(featureOf)
    return [...new Map(features.map((feature) => [feature.name, feature])).values()]
  } catch (error) {
    if (error instanceof TypeError) throw invalid(error.message)
    throw error
  }
}

export const makeWorkflowManager = ({
  storage,
  bundler,
  probe: load,
  validators,
  inTurn,
  scan,
  secrets,
  dispatch,
  activityHost,
  now,
  log,
  changed,
}: WorkflowManagerOptions): WorkflowManager => {
  /** Activities exist only where the dispatch Worker serves them, on its Activity host. */
  const activities = dispatch === undefined ? undefined : activityHost
  const activityTargetOf = (botId: string, name: string) =>
    activities === undefined ? null : activityTarget(activities, botId, name)

  /** Record a change to the whole bot that `caller` made, `subject` naming what, never a value. */
  const recordChange = (
    caller: WorkflowCaller,
    action: 'set-secret' | 'delete-secret' | 'write-database',
    subject: string,
  ) =>
    storage.recordChange(caller.botId, {
      workflowName: null,
      action,
      subject,
      actorId: caller.actorId,
      via: caller.via,
    })

  /** The revision of workflow `name` that runs now, if any. */
  const running = async (botId: string, name: string) =>
    (await storage.enabledRevisions(botId)).find((enabled) => enabled.name === name)

  /** As `running`, where it runs on the dispatch Worker. */
  const runningOn = async (botId: string, name: string) =>
    dispatch === undefined ? undefined : running(botId, name)

  /** The bot's commands, for one change `caller` makes to workflow `name`. */
  const commandsFor = ({ discord, botId }: WorkflowCaller, name: string) =>
    commandsOf(storage, discord, botId, name, log)

  /**
   * Have the dispatch Worker delete user Workers nothing runs. A failure never fails the agent's
   * call: the hourly sweep deletes them instead.
   */
  const retire = async (workers: RetiredWorkers) => {
    await dispatch
      ?.retire(workers)
      .catch((error: unknown) =>
        log(
          `Workflow ${workers.workflowId} of bot ${workers.botId}: its unused user Workers were not deleted, so the hourly sweep will: ${String(error)}`,
        ),
      )
  }

  /** Refuse a revision whose privileged intents Discord would refuse, or whose secrets aren't set. */
  const refuseUnready = async (
    caller: WorkflowCaller,
    revision: WorkflowRevision,
    applicationFlags: number,
  ) => {
    const refused = PRIVILEGED.filter(
      ([, intent, flags]) => (revision.intents & intent) !== 0 && (applicationFlags & flags) === 0,
    ).map(([intent]) => intent)
    if (refused.length > 0) {
      throw invalid(
        `Discord would refuse this bot's ${refused.join(' and ')} intent.`,
        `Turn on ${refused.join(' and ')} under Bot → Privileged Gateway Intents in the Discord Developer Portal, then enable the workflow again.`,
      )
    }
    if (revision.secrets.length > 0) {
      const set = new Set((await secrets.list(caller.botId)).map((secret) => secret.name))
      const unset = revision.secrets.filter((secret) => !set.has(secret))
      if (unset.length > 0) {
        throw invalid(
          `The workflow reads secrets that are not set: ${unset.join(', ')}.`,
          'Set each with discord_secret_set, then enable the workflow again.',
        )
      }
    }
  }

  const probe = async (caller: WorkflowCaller, bundle: string) => {
    const outcome = await load(caller, bundle)
    if (outcome.outcome !== 'completed') {
      throw invalid(`The workflow did not load: ${failure(outcome)}`)
    }
    return outcome.result as {
      readonly events: ReadonlyArray<string>
      readonly intents: number
      readonly route: boolean
      readonly schedules: ReadonlyArray<unknown>
      /** Missing from a dispatch Worker from before commands. */
      readonly commands?: ReadonlyArray<unknown>
      readonly settings: ReadonlyArray<unknown>
    }
  }

  const manager: WorkflowManager = {
    publish: async (
      caller,
      { name, source, grants, dependencies = {}, lockfile, database = false, activity, ...input },
    ) => {
      if (!WORKFLOW_NAME.test(name)) {
        throw invalid(
          'The name is not valid.',
          'name: use 1 to 63 lowercase letters, digits, and dashes, starting with a letter or digit.',
        )
      }
      if (activity !== undefined && activities === undefined) {
        throw invalid(
          'Discord Activities need workflows to run on Workers for Platforms, and this relay runs them on self-hosted runners or serves no Activity host.',
        )
      }
      const checked = activity === undefined ? undefined : activityFiles(activity)
      if (checked !== undefined && 'refusal' in checked) {
        throw invalid(`activity: ${checked.refusal}`)
      }
      const declaredSecrets = [...new Set(input.secrets)].sort()
      if (declaredSecrets.length > MAX_SECRETS) {
        throw invalid(`The workflow declares more than ${MAX_SECRETS} secrets.`)
      }
      const misnamed = declaredSecrets.filter((secret) => !SECRET_NAME.test(secret))
      if (misnamed.length > 0) {
        throw invalid(`Secret names ${misnamed.join(', ')} are not valid.`, SECRET_NAME_HINT)
      }
      if (declaredSecrets.includes(ACTIVITY_CLIENT_SECRET)) {
        throw invalid(
          `${ACTIVITY_CLIENT_SECRET} is the application's client secret, which only Textile's Activity sign-in reads; no workflow can.`,
          `secrets: leave out ${ACTIVITY_CLIENT_SECRET}.`,
        )
      }
      if (Buffer.byteLength(source) > SOURCE_LIMIT_BYTES) {
        throw invalid(`The source exceeds ${SOURCE_LIMIT_BYTES} bytes.`)
      }
      const { bundle, packages } = await buildRevision(bundler, {
        source,
        dependencies,
        ...(lockfile === undefined ? {} : { lockfile }),
      })
      const declared = await probe(caller, bundle)
      const supported = (event: string) => WORKFLOW_EVENTS.has(event) || event === SCHEDULE_EVENT
      const unsupported = declared.events.filter(
        (event) => !supported(event) && !SILENT_EVENTS.has(event),
      )
      if (unsupported.length > 0) {
        throw invalid(
          `Workflows can't listen for ${unsupported.join(', ')}.`,
          `source: listen for ${[...WORKFLOW_EVENTS].join(', ')}.`,
        )
      }
      const unknownIntents = declared.intents & ~KNOWN_INTENTS
      if (unknownIntents !== 0) {
        throw invalid(
          `The client declares intent bits Discord does not define: ${unknownIntents}.`,
          'source: use GatewayIntentBits names in the Client options.',
        )
      }
      const schedules = checkSchedules(declared.schedules)
      const events = declared.events.filter(supported)
      if (events.length === 0 && !declared.route) {
        throw invalid(
          'The workflow listens for no Gateway events or schedules, and has no fetch handler.',
          `source: add a listener with client.on(), for one of ${[...WORKFLOW_EVENTS].join(', ')}, or ${SCHEDULE_EVENT}; or answer HTTP requests with export default { fetch(request) { ... } }.`,
        )
      }
      const commands = await checkCommands(validators, declared.commands)
      const files = checked?.files ?? []
      const published = await storage.publishWorkflow({
        botId: caller.botId,
        name,
        source,
        bundle,
        packages,
        grants,
        events,
        intents: declared.intents,
        route: declared.route,
        schedules,
        commands,
        settings: checkSettings(declared.settings),
        secrets: declaredSecrets,
        database,
        activity: files,
        actorId: caller.actorId,
        via: caller.via,
        grantId: caller.grantId,
        commit: caller.commit,
      })
      // Storage numbers the revision, so it's sealed just after, from what was published here and
      // not what storage says it holds.
      const terms = termsOf({ bundle, source, grants, secrets: declaredSecrets, database }, files)
      const seal = await secrets.sealTerms(published, terms)
      if (!(await storage.sealRevision(published.workflowId, published.revision, null, seal))) {
        throw invalid(`Workflow ${name} was deleted or replaced while it was being published.`)
      }
      return { ...published, seal }
    },

    activityTarget: activityTargetOf,

    scanSource: scan,

    queryDatabase: async (caller, query) => {
      if (dispatch === undefined) {
        throw invalid(
          "The bot's database needs workflows to run on Workers for Platforms, and this relay runs them on self-hosted runners.",
        )
      }
      let answer: DatabaseAnswer
      try {
        answer = await dispatch.query({ ...query, botId: caller.botId })
      } catch (error) {
        if (error instanceof DatabaseRefusal) throw invalid(error.message)
        throw error
      }
      if (
        answer.ran &&
        answer.statements.some(({ changedDb }) => changedDb ?? !readsOnly(query.sql))
      ) {
        await recordChange(caller, 'write-database', writeSummary(query.sql))
      }
      return answer
    },

    setSecret: async (caller, name, value) => {
      if (!SECRET_NAME.test(name))
        throw invalid(`Secret name ${name} is not valid.`, SECRET_NAME_HINT)
      if (value === '' || Buffer.byteLength(value) > SECRET_VALUE_LIMIT_BYTES) {
        throw invalid(`A secret's value takes 1 to ${SECRET_VALUE_LIMIT_BYTES} bytes.`)
      }
      await secrets.set(caller.botId, name, value)
      await recordChange(caller, 'set-secret', name)
    },

    deleteSecret: async (caller, name) => {
      if (!(await secrets.delete(caller.botId, name))) {
        throw invalid(`No secret is named ${name}.`, 'name: list secrets with discord_secret_list.')
      }
      await recordChange(caller, 'delete-secret', name)
    },

    listSecrets: (botId) => secrets.list(botId),

    list: async (botId) => {
      const [workflows, enabled, declared, scheduled, changes] = await Promise.all([
        storage.listWorkflows(botId),
        storage.enabledRevisions(botId),
        storage.declaredCommands(botId),
        storage.pendingSchedules(botId, SCHEDULES_LISTED),
        storage.changeLog(botId, 20),
      ])
      return {
        workflows: workflows.map(({ name, latestRevision }) => {
          const revision = enabled.find((r) => r.name === name)
          const commands = declared.find(({ workflowName }) => workflowName === name)?.commands
          return {
            name,
            latestRevision,
            enabled:
              revision === undefined
                ? null
                : {
                    revision: revision.revision,
                    events: revision.events,
                    intents: intentNames(revision.intents),
                    route: revision.route ? routePath(botId, name) : null,
                    schedules: revision.schedules,
                    commands: (commands ?? []).map(commandLabel),
                    grants: revision.grants,
                    packages: revision.packages,
                    secrets: revision.secrets,
                    database: revision.database,
                    activity: revision.activity ? activityTargetOf(botId, name) : null,
                  },
          }
        }),
        scheduled: { pending: scheduled.total, soonest: scheduled.soonest },
        changes,
      }
    },

    enable: async (caller, name, requested, applicationFlags, check) => {
      const commands = await commandsFor(caller, name)
      const revision = await storage.loadWorkflowRevision(caller.botId, name, requested)
      if (revision === undefined) {
        throw invalid(
          requested === undefined
            ? `No workflow is named ${name}.`
            : `Workflow ${name} has no revision ${requested}.`,
          'name: list workflows with discord_workflow_list.',
        )
      }
      await check?.(revision)
      await refuseUnready(caller, revision, applicationFlags)
      commands.refuseTaken(revision.commands)
      const previous = await runningOn(caller.botId, name)
      // Uploaded before storage points at it, so a revision that can't run never replaces one
      // that does, and its first event, an interaction most of all, doesn't wait for it.
      const time = commands.timeLeft()
      await dispatch
        ?.deploy(
          {
            botId: caller.botId,
            workflowId: revision.workflowId,
            name,
            revision: revision.revision,
          },
          time,
        )
        .catch((error: unknown) => {
          const why = error instanceof Error ? error.message : String(error)
          throw invalid(
            `Revision ${revision.revision} of workflow ${name} was not enabled: its user Worker did not upload. ${time.aborted ? TOOK_TOO_LONG : why}`,
            previous === undefined
              ? 'The workflow stays disabled. Enable it again to retry the upload.'
              : `Revision ${previous.revision} stays enabled and running. Enable revision ${revision.revision} again to retry the upload.`,
          )
        })
      // Before the switch too: a refused command leaves what ran before running, which answers it.
      const { taken, failed } = await commands.register(revision.commands)
      if (failed !== undefined) {
        // What earlier changes left may hold the room this one needs, at Discord's limit on commands.
        await commands.sweep(revision.commands)
        const before = (await running(caller.botId, name))?.revision
        throw invalid(
          `Revision ${revision.revision} of workflow ${name} was not enabled. ${failed}`,
          ...(taken.length === 0
            ? []
            : [`Registered for it already: ${taken.map(commandLabel).join(', ')}.`]),
          before === undefined
            ? `The workflow stays disabled. Enable revision ${revision.revision} again to go on from there. Otherwise, Textile removes what was registered ${NEXT_CHANGE}`
            : `Revision ${before} stays enabled and running. Enable revision ${revision.revision} again to go on from there, or revision ${before} to put its commands back.`,
        )
      }
      const enabled = await storage.setEnabledRevision(
        caller.botId,
        name,
        revision.revision,
        caller.actorId,
        new Date(now()),
        caller.via,
        // The one checked above, never another published under its name meanwhile.
        revision.workflowId,
        caller.commit,
      )
      if (!enabled) {
        // Another host changed the bot meanwhile: show what its enabled workflows declare now.
        const declared = await storage.declaredCommands(caller.botId)
        const back = await commands.register(declared.flatMap((each) => each.commands))
        await commands.sweep()
        const issues =
          back.failed === undefined
            ? []
            : [
                `What runs still needs its commands back. ${back.failed} Enable the running revision of its workflow again to put them back.`,
              ]
        commands.refuseTaken(revision.commands, declared, issues)
        throw invalid(
          `Workflow ${name}, or its revision ${revision.revision}, was deleted or replaced while it was being enabled.`,
          'name: list workflows with discord_workflow_list, then enable it again.',
          ...issues,
        )
      }
      await changed(caller.botId)
      if (previous !== undefined && previous.revision !== revision.revision) {
        await retire({
          botId: caller.botId,
          workflowId: previous.workflowId,
          revision: previous.revision,
        })
      }
      return { ...revision, ...(await commands.sweep(revision.commands)) }
    },

    disable: async (caller, name) => {
      const commands = await commandsFor(caller, name)
      const previous = await runningOn(caller.botId, name)
      const disabled = await storage.setEnabledRevision(
        caller.botId,
        name,
        null,
        caller.actorId,
        new Date(now()),
        caller.via,
      )
      if (!disabled) {
        throw invalid(`No workflow is named ${name}.`)
      }
      await changed(caller.botId)
      if (previous !== undefined) {
        await retire({ botId: caller.botId, workflowId: previous.workflowId })
      }
      return commands.sweep()
    },

    delete: async (caller, name) => {
      const commands = await commandsFor(caller, name)
      // A disabled workflow's user Workers went when it was disabled.
      const previous = await runningOn(caller.botId, name)
      if (!(await storage.deleteWorkflow(caller.botId, name, caller.actorId, caller.via))) {
        throw invalid(`No workflow is named ${name}.`)
      }
      await changed(caller.botId)
      if (previous !== undefined) {
        await retire({ botId: caller.botId, workflowId: previous.workflowId })
      }
      return commands.sweep()
    },

    runs: (botId, query) =>
      storage.workflowRuns(botId, { ...query, since: new Date(now() - RUN_RETENTION_MS) }),
  }
  return {
    ...manager,
    enable: (caller, ...rest) => inTurn(caller.botId, () => manager.enable(caller, ...rest)),
    disable: (caller, name) => inTurn(caller.botId, () => manager.disable(caller, name)),
    delete: (caller, name) => inTurn(caller.botId, () => manager.delete(caller, name)),
  }
}
