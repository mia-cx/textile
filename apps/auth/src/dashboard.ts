/**
 * The dashboard's API: what textile.cx shows a signed-in person about the bots they manage. The
 * site reaches it through its service binding to this Worker, with the person's relay token, at
 * `/api/dashboard/*`:
 *
 * - `GET bots`: the bots they manage.
 * - `GET bots/<bot>/workflows`: one bot and its workflows, as `discord_workflow_list` lists them.
 * - `GET bots/<bot>/workflows/<name>`: one workflow's kept revisions and recent runs, with logs.
 * - `GET bots/<bot>/workflows/<name>/revisions/<n>`: one revision, source included.
 * - `POST bots/<bot>/workflows/<name>/enable`, with an optional `{ revision }`, `.../disable`, and
 *   `.../delete`: the changes the MCP tools make, made by the person.
 *
 * Workflows are read through the same manager the MCP tools use.
 */
import type { WorkflowManager } from '@textile/isolate/cloud'
import type { LinkedBot, Storage } from '@textile/storage'

/** Where the dashboard's API is served. */
export const DASHBOARD_PREFIX = '/api/dashboard/'

/** A bot as the dashboard lists it. */
export interface DashboardBot {
  readonly id: string
  /** Its Discord username, or null while Discord can't be asked. */
  readonly name: string | null
  readonly avatarUrl: string
  /**
   * Textile is running its shards, which may still be connecting or reconnecting: what Textile
   * keeps running, not what Discord sees connected.
   */
  readonly running: boolean
  /** Discord refused its stored token, so it stays offline until the token is replaced. */
  readonly refused: boolean
}

export interface Dashboard {
  /** Answers a dashboard API request from `userId`, the signed-in person. */
  readonly serve: (request: Request, userId: string) => Promise<Response>
}

/** What a person does to a workflow from the dashboard. */
const ACTIONS = ['enable', 'disable', 'delete'] as const
type WorkflowAction = (typeof ACTIONS)[number]
const isAction = (action: string): action is WorkflowAction =>
  (ACTIONS as ReadonlyArray<string>).includes(action)

/** A bot's workflows as the dashboard reaches them, through the manager the MCP tools use. */
export interface DashboardWorkflows {
  readonly manager: WorkflowManager
  /**
   * Make `action` as `actorId`: for `enable`, `revision`, or the latest. Resolves to why it was
   * refused, as the tools would say, or undefined once done.
   */
  readonly change: (
    botId: string,
    actorId: string,
    change: {
      readonly action: WorkflowAction
      readonly name: string
      readonly revision: number | undefined
    },
  ) => Promise<string | undefined>
}

/** A bot's Discord user, as far as the dashboard reads it. */
interface BotUser {
  readonly username: string
  readonly avatar: string | null
}

const CDN = 'https://cdn.discordapp.com'
/** Discord's default avatars, picked by the user ID's timestamp bits. */
const DEFAULT_AVATARS = 6n
const ID_TIMESTAMP_SHIFT = 22n
/** How many of a workflow's runs its page shows: the newest. */
const RUNS_SHOWN = 50

const avatarUrl = (id: string, avatar: string | null) =>
  avatar === null
    ? `${CDN}/embed/avatars/${(BigInt(id) >> ID_TIMESTAMP_SHIFT) % DEFAULT_AVATARS}.png`
    : `${CDN}/avatars/${id}/${avatar}.png?size=128`

const isBotUser = (user: unknown): user is BotUser =>
  typeof user === 'object' &&
  user !== null &&
  'username' in user &&
  typeof user.username === 'string' &&
  'avatar' in user &&
  (user.avatar === null || typeof user.avatar === 'string')

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const notFound = () => json(404, { error: 'not_found' })

/** A path's segments after the prefix, each decoded, or undefined when one won't decode. */
const segmentsOf = (pathname: string) => {
  try {
    return pathname.slice(DASHBOARD_PREFIX.length).split('/').map(decodeURIComponent)
  } catch {
    return undefined
  }
}

export const createDashboard = ({
  storage,
  user,
  workflows,
}: {
  readonly storage: () => Promise<
    Pick<Storage, 'linkedBots' | 'listWorkflowRevisions' | 'loadRevisionSource'>
  >
  /** The bot's own Discord user, through its broker, which holds its token. Without a broker, none. */
  readonly user?: ((botId: string) => Promise<unknown>) | undefined
  /** The bot's workflows as the MCP tools reach them. Without them, as when workflows don't run here, none. */
  readonly workflows?: (() => Promise<DashboardWorkflows>) | undefined
}): Dashboard => {
  /** `linked` as the dashboard shows them. A bot Discord can't be asked about still lists, by ID. */
  const describe = async (linked: ReadonlyArray<LinkedBot>) => {
    const users = await Promise.allSettled(
      linked.map(({ botId, rejectedCode }) => (rejectedCode === null ? user?.(botId) : null)),
    )
    return linked.map(({ botId, running, rejectedCode }, at): DashboardBot => {
      const answer = users[at]
      const found = answer?.status === 'fulfilled' && isBotUser(answer.value) ? answer.value : null
      return {
        id: botId,
        name: found?.username ?? null,
        avatarUrl: avatarUrl(botId, found?.avatar ?? null),
        running,
        refused: rejectedCode !== null,
      }
    })
  }

  /**
   * One workflow's page: its kept revisions, its newest runs, and who is looking, so the page can
   * say "you".
   */
  const workflow = async (
    manager: WorkflowManager,
    botId: string,
    name: string,
    viewer: string,
  ) => {
    const [revisions, runs] = await Promise.all([
      (await storage()).listWorkflowRevisions(botId, name),
      manager.runs(botId, { name, limit: RUNS_SHOWN }),
    ])
    return revisions.length === 0 ? notFound() : json(200, { revisions, runs, viewer })
  }

  /** One revision with its source, never its bundle, which only runs need. */
  const revision = async (botId: string, name: string, n: string) => {
    const number = Number(n)
    if (!/^[1-9]\d*$/.test(n) || !Number.isSafeInteger(number)) return notFound()
    const found = await (await storage()).loadRevisionSource(botId, name, number)
    return found === undefined ? notFound() : json(200, { revision: found })
  }

  /**
   * Enable (a revision, the latest by default, which rolls back when it's older), disable, or
   * delete a workflow, as `userId`. A refusal, such as an upload that failed and left the running
   * revision in place, answers 422 with why.
   */
  const change = async (
    request: Request,
    access: DashboardWorkflows,
    botId: string,
    userId: string,
    name: string,
    action: string,
  ) => {
    if (!isAction(action)) return notFound()
    const body: unknown = await request.json().catch(() => ({}))
    const asked =
      typeof body === 'object' && body !== null && 'revision' in body ? body.revision : undefined
    if (asked !== undefined && !(Number.isSafeInteger(asked) && Number(asked) > 0)) {
      return json(400, { error: 'invalid_revision' })
    }
    const revision = asked === undefined ? undefined : Number(asked)
    const refused = await access.change(botId, userId, { action, name, revision })
    return refused === undefined ? json(200, { done: action }) : json(422, { error: refused })
  }

  return {
    serve: async (request, userId) => {
      const writing = request.method === 'POST'
      if (!writing && request.method !== 'GET') return json(405, { error: 'method_not_allowed' })
      const path = segmentsOf(new URL(request.url).pathname)
      if (path === undefined) return notFound()
      const linked = await (await storage()).linkedBots(userId)
      const [root, botId, section, name, more, n] = path
      if (root !== 'bots') return notFound()
      if (botId === undefined && !writing) return json(200, { bots: await describe(linked) })
      // Someone who doesn't manage the bot learns nothing about it, not even that it exists.
      const managed = linked.find((bot) => bot.botId === botId)
      if (managed === undefined || section !== 'workflows' || workflows === undefined) {
        return notFound()
      }
      const { botId: id } = managed
      const access = await workflows()
      if (writing) {
        return name !== undefined && more !== undefined && path.length === 5
          ? change(request, access, id, userId, name, more)
          : notFound()
      }
      const { manager } = access
      if (name === undefined) {
        const [[bot], listing] = await Promise.all([describe([managed]), manager.list(id)])
        return json(200, { bot, workflows: listing })
      }
      if (more === undefined) return workflow(manager, id, name, userId)
      if (more === 'revisions' && n !== undefined && path.length === 6) {
        return revision(id, name, n)
      }
      return notFound()
    },
  }
}
