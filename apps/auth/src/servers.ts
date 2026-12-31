/**
 * The settings panels' API: what textile.cx shows a server owner about the bots in their servers,
 * and the settings they change there. The site reaches it as it reaches the dashboard's API
 * (`dashboard.ts`), at `/api/dashboard/servers*`, with the person's own session:
 *
 * - `GET servers`: the servers they manage that a bot with settings is in, or 403 `guilds_scope`
 *   when their sign-in never asked Discord for their servers.
 * - `GET servers/<server>`: one server, its roles and channels to pick from, and each bot in it
 *   with its features, what they are set to, and their defaults.
 * - `POST servers/<server>/bots/<bot>/<workflow>/<feature>/set` (`{ changes }`): change settings by
 *   name, null for one to reset, as the feature's `/<feature> set` does. No change turns it on.
 * - `POST …/reset`: forget them all, which turns the feature off there.
 *
 * Only the first lists by what Discord told the person's sign-in, and it grants nothing: every
 * other request asks Discord, as the bot, who the person is in that server at that moment. A server
 * they don't manage isn't there, and a refused change answers 422 with why.
 *
 * Which bots are in a server, the bot hosts say, so no other bot asks Discord anything. Both `GET`s
 * answer `incomplete: true` when a bot may be missing, because its host or Discord didn't answer.
 */
import {
  computeEffectivePermissions,
  has,
  type OverwriteLike,
  type RoleLike,
} from '@mia-cx/discord-catalog'
import {
  changesTo,
  holds,
  roleRefusal,
  type ServerRole,
  type Standing,
  settingsKey,
  storedIn,
  storedKv,
} from '@textile/isolate/cloud'
import type { PersonGuild } from '@textile/login'
import type { Setting, SettingValue, Storage } from '@textile/storage'
import { avatarUrl, CDN, isBotUser, json, notFound } from './dashboard.ts'

/** A server as Discord's API gives it to a bot in it, with the person and what they may see. */
export interface BotServer {
  readonly guild: {
    readonly id: string
    readonly name: string
    readonly icon: string | null
    readonly owner_id: string
    readonly roles: ReadonlyArray<RoleLike & ServerRole>
  }
  readonly member: { readonly roles: ReadonlyArray<string> }
  readonly channels: ReadonlyArray<ServerChannel>
}

interface ServerChannel {
  readonly id: string
  readonly name: string
  readonly type: number
  readonly position: number
  readonly parent_id?: string | null
  readonly permission_overwrites?: ReadonlyArray<OverwriteLike>
}

/** What a server's page asks of each bot, through the broker that holds its token. */
export interface ServerBots {
  /** The server as the bot sees it now, or undefined when the bot or the person isn't in it. */
  readonly server: (
    botId: string,
    guildId: string,
    userId: string,
  ) => Promise<BotServer | undefined>
  /** The bot's own Discord user. */
  readonly user: (botId: string) => Promise<unknown>
}

/** A server as the site lists it. */
export interface ListedServer {
  readonly id: string
  readonly name: string
  readonly iconUrl: string | null
}

/** Channels under one category, or under none. */
export interface ChannelGroup {
  readonly category: string | null
  readonly channels: ReadonlyArray<{ readonly id: string; readonly name: string }>
}

/** One feature of a bot in a server. */
export interface FeaturePanel {
  readonly workflow: string
  readonly name: string
  readonly description: string
  readonly settings: ReadonlyArray<Setting & { readonly name: string }>
  /** What is set, by setting, without defaults; null where the feature is off. */
  readonly values: Readonly<Record<string, SettingValue>> | null
}

export interface BotPanels {
  readonly id: string
  /** Its Discord username, or null while Discord can't be asked. */
  readonly name: string | null
  readonly avatarUrl: string
  readonly features: ReadonlyArray<FeaturePanel>
}

export interface Servers {
  /** Answers a request below `servers` from `userId`, the person signed in to the site. */
  readonly serve: (
    request: Request,
    path: ReadonlyArray<string>,
    userId: string,
  ) => Promise<Response>
}

const ID = /^\d{17,20}$/
const unavailable = () => json(502, { error: 'unavailable' })
/** Discord's channel types that matter to their order: voice and stages come after text. */
const CATEGORY = 4
const VOICE = [2, 13]

const listed = ({ id, name, icon }: Pick<PersonGuild, 'id' | 'name' | 'icon'>): ListedServer => ({
  id,
  name,
  iconUrl: icon === null ? null : `${CDN}/icons/${id}/${icon}.png?size=128`,
})

const standingOf = ({ guild, member }: BotServer, userId: string): Standing => ({
  guildId: guild.id,
  ownerId: guild.owner_id,
  roles: guild.roles,
  memberId: userId,
  memberRoleIds: member.roles,
})

/** The person's permissions in the server, or in one of its channels, as Discord works them out. */
const permissionsOf = (server: BotServer, userId: string, channel?: ServerChannel) =>
  computeEffectivePermissions({
    guildId: server.guild.id,
    guildOwnerId: server.guild.owner_id,
    memberId: userId,
    memberRoleIds: server.member.roles,
    roles: server.guild.roles,
    overwrites: channel?.permission_overwrites ?? [],
  }).permissions

/** The channels the person can see, as Discord lists them: by category, text before voice. */
const channelsFor = (server: BotServer, userId: string): ReadonlyArray<ChannelGroup> => {
  const visible = server.channels
    .filter((channel) => permissionsOf(server, userId, channel).includes('ViewChannel'))
    .toSorted(
      (a, b) =>
        Number(VOICE.includes(a.type)) - Number(VOICE.includes(b.type)) ||
        a.position - b.position ||
        (BigInt(a.id) < BigInt(b.id) ? -1 : 1),
    )
  const categories = visible.filter(({ type }) => type === CATEGORY)
  const others = visible.filter(({ type }) => type !== CATEGORY)
  const known = new Set(categories.map(({ id }) => id))
  const shown = ({ id, name }: ServerChannel) => ({ id, name })
  return [
    {
      category: null,
      channels: others.filter(({ parent_id }) => !known.has(parent_id ?? '')).map(shown),
    },
    // A category is a channel too, and a setting may name one.
    ...categories.map((category) => ({
      category: category.name,
      channels: [category, ...others.filter(({ parent_id }) => parent_id === category.id)].map(
        shown,
      ),
    })),
  ].filter(({ channels }) => channels.length > 0)
}

/** The changes a body asks for, each what a form can send, or undefined for a bad body. */
const changesIn = (body: unknown): Readonly<Record<string, unknown>> | undefined => {
  const changes =
    typeof body === 'object' && body !== null && 'changes' in body ? body.changes : undefined
  if (typeof changes !== 'object' || changes === null || Array.isArray(changes)) return undefined
  const sent = (value: unknown) =>
    value === null ||
    ['string', 'number', 'boolean'].includes(typeof value) ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  return Object.values(changes).every(sent) ? { ...changes } : undefined
}

export const createServers = ({
  storage,
  bots,
  guilds,
  perPerson,
  log,
}: {
  readonly storage: () => Promise<
    Pick<
      Storage,
      | 'botsWithSettingsIn'
      | 'declaredSettings'
      | 'loadWorkflowValue'
      | 'storeWorkflowValue'
      | 'deleteWorkflowValue'
      | 'recordChange'
    >
  >
  readonly bots: ServerBots
  /** The person's servers as their sign-in lets Textile see them, or undefined when it doesn't. */
  readonly guilds: (request: Request) => Promise<ReadonlyArray<PersonGuild> | undefined>
  /** How often one person may ask, since each server's page asks Discord as the bots in it. */
  readonly perPerson: RateLimit
  readonly log: (message: string) => void
}): Servers => {
  const list = async (request: Request) => {
    const all = await guilds(request)
    if (all === undefined) return json(403, { error: 'guilds_scope' })
    const managed = all.filter(
      ({ owner, permissions }) => owner || has(BigInt(permissions), 'ManageGuild'),
    )
    if (managed.length === 0) return json(200, { servers: [], incomplete: false })
    const found = await (await storage()).botsWithSettingsIn(managed.map(({ id }) => id))
    const present = new Set(found.bots.flatMap(({ servers }) => servers))
    return json(200, {
      servers: managed.filter(({ id }) => present.has(id)).map(listed),
      incomplete: found.incomplete,
    })
  }

  /** The server as bot `botId` sees it now, or undefined unless `userId` has Manage Server in it. */
  const managedServer = async (botId: string, guildId: string, userId: string) => {
    const server = await bots.server(botId, guildId, userId)
    return server !== undefined && permissionsOf(server, userId).includes('ManageGuild')
      ? server
      : undefined
  }

  /** A bot's features, and what each is set to in server `guildId`. */
  const panels = async (botId: string, guildId: string): Promise<BotPanels> => {
    const stored = await storage()
    const [declared, user] = await Promise.all([
      stored.declaredSettings(botId),
      bots.user(botId).catch(() => undefined),
    ])
    const panels = declared.flatMap(({ workflowId, workflowName, features }) =>
      features.map(async (feature): Promise<FeaturePanel> => {
        const kept = storedIn(
          await stored.loadWorkflowValue(workflowId, settingsKey(feature.name, guildId)),
        )
        const settings = Object.entries(feature.settings)
        return {
          workflow: workflowName,
          name: feature.name,
          description: feature.description,
          settings: settings.map(([name, setting]) => ({ name, ...setting })),
          values:
            kept === undefined
              ? null
              : Object.fromEntries(
                  settings.flatMap(([name, setting]) => {
                    const at = kept[name]
                    return holds(setting, at) ? [[name, at]] : []
                  }),
                ),
        }
      }),
    )
    const known = isBotUser(user) ? user : undefined
    return {
      id: botId,
      name: known?.username ?? null,
      avatarUrl: avatarUrl(botId, known?.avatar ?? null),
      features: await Promise.all(panels),
    }
  }

  const show = async (guildId: string, userId: string) => {
    const located = await (await storage()).botsWithSettingsIn([guildId])
    const answers = await Promise.allSettled(
      located.bots.map(async ({ botId }) => {
        const server = await managedServer(botId, guildId, userId)
        return server === undefined ? [] : [{ server, panels: await panels(botId, guildId) }]
      }),
    )
    const failed = answers.filter((answer) => answer.status === 'rejected')
    for (const { reason } of failed) log(`A bot's server could not be read: ${String(reason)}`)
    const incomplete = located.incomplete || failed.length > 0
    const found = answers.flatMap((answer) => (answer.status === 'fulfilled' ? answer.value : []))
    const [first] = found
    // Not "not found" while a bot that would show it may be missing.
    if (first === undefined) return incomplete ? unavailable() : notFound()
    const { server } = first
    const standing = standingOf(server, userId)
    return json(200, {
      server: listed(server.guild),
      bots: found.map(({ panels }) => panels),
      incomplete,
      roles: server.guild.roles
        .filter(({ id }) => id !== guildId)
        .toSorted((a, b) => b.position - a.position)
        .map(({ id, name }) => ({
          id,
          name,
          /** Whether the person could give it out, so may choose it. */
          choosable: roleRefusal([id], standing, () => '') === undefined,
        })),
      channels: channelsFor(server, userId),
    })
  }

  /** `set` or `reset` one feature's settings in a server, as `userId`. */
  const change = async (
    request: Request,
    [guildId = '', botId = '', workflow, name = '', how]: ReadonlyArray<string>,
    userId: string,
  ) => {
    const stored = await storage()
    const declaring = (await stored.declaredSettings(botId)).find(
      ({ workflowName }) => workflowName === workflow,
    )
    const feature = declaring?.features.find((declared) => declared.name === name)
    if (declaring === undefined || feature === undefined) return notFound()
    const server = await managedServer(botId, guildId, userId)
    if (server === undefined) {
      return json(422, { error: `You need Manage Server to configure /${name}.` })
    }
    const { workflowId } = declaring
    const key = settingsKey(name, guildId)
    const record = (action: 'set-settings' | 'reset-settings') =>
      stored.recordChange(botId, {
        workflowName: declaring.workflowName,
        action,
        subject: `${name} in server ${guildId}`,
        actorId: userId,
        via: 'dashboard',
      })
    if (how === 'reset') {
      if (await stored.deleteWorkflowValue(workflowId, key)) await record('reset-settings')
      return json(200, { done: 'reset' })
    }

    const asked = changesIn(await request.json().catch(() => undefined))
    if (asked === undefined) return json(400, { error: 'invalid_changes' })
    const visible = channelsFor(server, userId).flatMap(({ channels }) => channels)
    const names = {
      role: server.guild.roles.map((role) => ({
        ...role,
        name: `@${role.name.replace(/^@/, '')}`,
      })),
      channel: visible.map((channel) => ({ ...channel, name: `#${channel.name}` })),
    }
    const answer = await changesTo(feature, asked, {
      standing: async () => standingOf(server, userId),
      hasChannel: (id) => visible.some((channel) => channel.id === id),
      show: (type, id) => names[type].find((one) => one.id === id)?.name ?? `That ${type}`,
    })
    if ('error' in answer) return json(422, { error: answer.error })
    const kv = storedKv(stored, workflowId)
    const full = await kv.set(key, JSON.stringify(answer.apply(storedIn(await kv.get(key)))))
    // The store's own words tell whoever writes the workflow what to delete, not a server's owner.
    if (full !== undefined) return json(422, { error: 'This bot has no room left to save that.' })
    await record('set-settings')
    return json(200, { done: 'set' })
  }

  return {
    serve: async (request, path, userId) => {
      const [guildId, section, ...rest] = path
      try {
        if (!(await perPerson.limit({ key: userId })).success) {
          return json(429, { error: 'too_many_requests' })
        }
        if (request.method === 'GET') {
          if (guildId === undefined) return await list(request)
          return ID.test(guildId) && section === undefined
            ? await show(guildId, userId)
            : notFound()
        }
        const [botId = '', , , how] = rest
        if (
          request.method !== 'POST' ||
          guildId === undefined ||
          !ID.test(guildId) ||
          section !== 'bots' ||
          !ID.test(botId) ||
          rest.length !== 4 ||
          (how !== 'set' && how !== 'reset')
        ) {
          return notFound()
        }
        return await change(request, [guildId, ...rest], userId)
      } catch (error) {
        log(`A settings panel failed: ${String(error)}`)
        return unavailable()
      }
    },
  }
}
