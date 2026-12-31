import { OperationCatalog } from '@mia-cx/discord-catalog'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { makeBroker } from '../src/broker.ts'
import { prepareScript } from '../src/bundle.ts'
import { type GatewayEvent, makeIsolateHost } from '../src/isolate-host.ts'
import { SETTINGS_CASES, SETTINGS_FEATURE, SETTINGS_SERVER } from '../src/settings-cases.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const USER = { id: '456789012345678901', username: 'mia', discriminator: '0' }
const OWNER = { id: '456789012345678903', username: 'owner', discriminator: '0' }
const NEWCOMER = { id: '456789012345678902', username: 'new', discriminator: '0' }
const APPLICATION = '345678901234567890'
const GUILD = SETTINGS_SERVER.id
const OTHER_GUILD = '223456789012345679'
const [CHANNEL, OTHER_CHANNEL] = SETTINGS_SERVER.channelIds
const MANAGE_GUILD = '32'
const MANAGE_GUILD_AND_ROLES = String((1n << 5n) | (1n << 28n))

/**
 * The guild's roles. The member configuring autorole holds MOD; HELPER manages the server but not
 * its roles.
 */
const { newcomer: ROLE, helper: HELPER, moderator: MOD, admin: ADMIN } = SETTINGS_SERVER.roleIds
const ROLES = SETTINGS_SERVER.roles.map((role) => ({
  ...role,
  color: 0,
  hoist: false,
  mentionable: false,
  flags: 0,
}))

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))

const SETTINGS = `{
  name: 'autorole',
  description: 'Give new members a role',
  settings: {
    role: { type: 'role', description: 'The role new members get' },
    bots: { type: 'boolean', default: false, description: 'Give bots the role too' },
    quiet: { type: 'channel', list: true, description: 'Channels to stay quiet in' },
    greeting: { type: 'string', maxLength: 1500, description: 'What to tell new members' },
    extra: { type: 'role', list: true, description: 'More roles new members get' },
  },
}`

/** Autorole, as an agent writes it with settings: nothing about any one server in its source. */
const autoroleWith = (settings: string) => `
import { Client, Events, GatewayIntentBits } from 'discord.js'
import { defineSettings } from 'textile'

const autorole = defineSettings(${settings})
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] })

client.on(Events.InteractionCreate, (interaction) => autorole.handle(interaction))
client.on(Events.GuildMemberAdd, async (member) => {
  const settings = await autorole.get(member.guild.id)
  if (settings?.role === undefined) return
  await member.roles.add(settings.role)
})
`

/** The types Discord gives the options of a command, by what they hold. A role comes as text. */
const OPTION_TYPES = { string: 3, number: 4, boolean: 5 }

/** Who runs the command: a member who manages the server and its roles, below ADMIN. */
const MANAGER = { user: USER, permissions: MANAGE_GUILD_AND_ROLES, roles: [MOD] }
type Caller = { user: { id: string }; permissions: string; roles: ReadonlyArray<string> }

/** An interaction from `caller` in `guildId`, of `type` with `data`. */
const interactionOf = (
  guildId: string,
  caller: Caller,
  type: number,
  data: Record<string, unknown>,
  more: Record<string, unknown> = {},
): GatewayEvent => ({
  t: 'INTERACTION_CREATE',
  d: {
    id: '700000000000000001',
    application_id: APPLICATION,
    type,
    token: 'interaction-token',
    version: 1,
    guild_id: guildId,
    channel_id: CHANNEL,
    channel: { id: CHANNEL, type: 0 },
    member: { ...caller, joined_at: '2026-01-01T00:00:00.000Z' },
    app_permissions: '0',
    locale: 'en-US',
    entitlements: [],
    authorizing_integration_owners: {},
    data,
    ...more,
  },
})

const interaction = (
  guildId: string,
  subcommand: string,
  options: ReadonlyArray<{ name: string; type: number; value: unknown }> = [],
  caller: Caller = MANAGER,
): GatewayEvent =>
  interactionOf(guildId, caller, 2, {
    id: '800000000000000001',
    name: 'autorole',
    type: 1,
    options: [{ type: 1, name: subcommand, options }],
  })

/** Picking `values` with the select `set` answered with for the list `setting`. */
const pick = (
  setting: string,
  values: ReadonlyArray<string>,
  caller: Caller = MANAGER,
): GatewayEvent =>
  interactionOf(
    GUILD,
    caller,
    3,
    {
      custom_id: `textile-settings:autorole:${setting}`,
      component_type: setting === 'quiet' ? 8 : 6,
      values,
      resolved: {},
    },
    {
      message: {
        id: '900000000000000001',
        channel_id: CHANNEL,
        author: BOT,
        content: '',
        timestamp: '2026-12-13T00:00:00.000Z',
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        attachments: [],
        embeds: [],
        pinned: false,
        type: 0,
        flags: 64 | 32768,
        components: [],
      },
    },
  )

const setRole = (role: string, caller = MANAGER) =>
  interaction(GUILD, 'set', [{ name: 'role', type: 8, value: role }], caller)

const memberJoins = (guildId: string): GatewayEvent => ({
  t: 'GUILD_MEMBER_ADD',
  d: {
    guild_id: guildId,
    user: NEWCOMER,
    roles: [],
    joined_at: '2026-12-10T00:00:00.000Z',
    deaf: false,
    mute: false,
    flags: 0,
  },
})

const CALLBACK = '/interactions/700000000000000001/interaction-token/callback'
const OFF = '/autorole is off in this server. Turn it on with `/autorole set`.'

interface Reply {
  readonly content: string
  readonly files: ReadonlyArray<readonly [name: string, text: string]>
}

interface Callback {
  readonly type: number
  readonly data: {
    readonly content?: string
    readonly flags?: number
    readonly components?: ReadonlyArray<Record<string, unknown>>
  }
  readonly files: ReadonlyArray<readonly [name: string, text: string]>
}

/** `set`'s selects, as `values` fills them, below `notice`. */
const pickers = (
  values: { readonly quiet?: ReadonlyArray<string>; readonly extra?: ReadonlyArray<string> },
  heading: string,
  notice?: string,
) => [
  { type: 10, content: notice === undefined ? heading : `${notice}\n\n${heading}` },
  { type: 10, content: '**quiet**: Channels to stay quiet in' },
  {
    type: 1,
    components: [
      {
        type: 8,
        custom_id: 'textile-settings:autorole:quiet',
        min_values: 0,
        max_values: 25,
        default_values: (values.quiet ?? []).map((id) => ({ id, type: 'channel' })),
      },
    ],
  },
  { type: 10, content: '**extra**: More roles new members get' },
  {
    type: 1,
    components: [
      {
        type: 6,
        custom_id: 'textile-settings:autorole:extra',
        min_values: 0,
        max_values: 25,
        default_values: (values.extra ?? []).map((id) => ({ id, type: 'role' })),
      },
    ],
  },
]

/** The heading above the selects, with the typed settings as `lines` show them. */
const headingOf = (...lines: ReadonlyArray<string>) =>
  ['**/autorole** settings in this server. Each choice below saves at once.', ...lines].join('\n')
const UNSET = ['- role: not set', '- bots: false', '- greeting: not set']

/** One bot's autorole workflow, with the KV store its runs share. */
const autorole = (settings = SETTINGS, kv = new Map<string, string>()) => {
  const run = async (event: GatewayEvent) => {
    const calls: Array<readonly [string, string, unknown]> = []
    const broker = makeBroker({
      operations: catalog.all,
      grants: { operations: [], families: ['interaction', 'webhook', 'role', 'guild'], hosts: [] },
      interaction: {
        id: '700000000000000001',
        applicationId: APPLICATION,
        token: 'interaction-token',
      },
      discord: (call) => {
        calls.push([call.method, call.route, call.upload ?? call.body])
        if (call.method === 'GET') {
          return Effect.succeed({
            id: GUILD,
            name: 'Guild',
            owner_id: OWNER.id,
            roles: ROLES,
            emojis: [],
            stickers: [],
            features: [],
          })
        }
        return Effect.succeed(new ArrayBuffer(0))
      },
      kv: {
        get: async (key) => kv.get(key),
        set: async (key, value) => void kv.set(key, value),
        delete: async (key) => void kv.delete(key),
      },
      onDenied: ({ reason }) => calls.push(['DENIED', reason, undefined]),
    })
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(autoroleWith(settings)),
      timeoutMs: 10_000,
      input: { event },
      broker,
    })
    expect(outcome).toMatchObject({ outcome: 'completed' })
    return calls
  }
  /** How the interaction was answered, which only the member who ran it sees, in one message. */
  const respond = async (event: GatewayEvent): Promise<Callback> => {
    const calls = await run(event)
    const callback = calls.at(-1)
    // Only choosing a role reads the guild first.
    expect(calls.slice(0, -1).map(([method, route]) => [method, route])).toEqual(
      calls.length > 1 ? [['GET', `/guilds/${GUILD}`]] : [],
    )
    expect(callback?.slice(0, 2)).toEqual(['POST', CALLBACK])
    const upload = callback?.[2] as {
      fields?: { payload_json: string }
      files?: ReadonlyArray<{ name: string; data: Buffer }>
    }
    const body = (
      upload.fields === undefined ? upload : JSON.parse(upload.fields.payload_json)
    ) as Omit<Callback, 'files'>
    expect(body.data).toMatchObject({ allowed_mentions: { parse: [] } })
    return {
      ...body,
      files: (upload.files ?? []).map((file) => [file.name, file.data.toString()] as const),
    }
  }
  /** A text answer, in one message. */
  const reply = async (event: GatewayEvent): Promise<Reply> => {
    const { type, data, files } = await respond(event)
    expect({ type, flags: data.flags }).toEqual({ type: 4, flags: 64 })
    expect(data.content?.length).toBeLessThanOrEqual(2000)
    return { content: data.content ?? '', files }
  }
  const answer = async (event: GatewayEvent) => {
    const { content, files } = await reply(event)
    expect(files).toEqual([])
    return content
  }
  /** `set`'s selects: a new message for the command, the same message again for a pick. */
  const selects = async (event: GatewayEvent) => {
    const { type, data } = await respond(event)
    if (type === 4) expect(data.flags).toBe(64 | 32768)
    else expect(type).toBe(7)
    return data.components
  }
  const stored = () => JSON.parse(kv.get(`settings:autorole:${GUILD}`) ?? 'null')
  return { kv, run, respond, reply, answer, selects, stored }
}

describe('defineSettings', () => {
  it('generates a command for members with Manage Server, in servers only, picking lists of IDs apart', async () => {
    const outcome = await makeIsolateHost().run({
      botId: BOT.id,
      queue: BOT.id,
      botUser: BOT,
      modules: await prepareScript(
        `import { defineSettings } from 'textile'\nexport default () => defineSettings(${SETTINGS}).command`,
      ),
      timeoutMs: 10_000,
      broker: async () => new Response(null, { status: 404 }),
    })

    expect(outcome).toMatchObject({ outcome: 'completed' })
    expect(outcome.outcome === 'completed' && outcome.result).toEqual({
      name: 'autorole',
      description: 'Give new members a role',
      default_member_permissions: MANAGE_GUILD,
      integration_types: [0],
      contexts: [0],
      options: [
        { type: 1, name: 'view', description: "Show this server's autorole settings" },
        {
          type: 1,
          name: 'set',
          description: 'Change autorole settings, turning it on in this server',
          // The lists of channels and roles are picked with the selects `set` answers with.
          options: [
            { type: 8, name: 'role', description: 'The role new members get', required: false },
            { type: 5, name: 'bots', description: 'Give bots the role too', required: false },
            {
              type: 3,
              name: 'greeting',
              description: 'What to tell new members',
              required: false,
              max_length: 1500,
            },
          ],
        },
        {
          type: 1,
          name: 'reset',
          description: 'Reset one setting, or all of them to turn autorole off in this server',
          options: [
            {
              type: 3,
              name: 'setting',
              description: 'The setting to reset. Leave it out to reset them all.',
              required: false,
              choices: [
                { name: 'role', value: 'role' },
                { name: 'bots', value: 'bots' },
                { name: 'quiet', value: 'quiet' },
                { name: 'greeting', value: 'greeting' },
                { name: 'extra', value: 'extra' },
              ],
            },
          ],
        },
      ],
    })
  })

  it('views, sets, picks, and resets a server’s settings', async () => {
    const { kv, answer, selects, stored } = autorole()

    expect(await answer(interaction(GUILD, 'view'))).toBe(OFF)

    // Set turns it on and answers with a select for each list, holding what's saved.
    expect(
      await selects(interaction(GUILD, 'set', [{ name: 'role', type: 8, value: ROLE }])),
    ).toEqual(pickers({}, headingOf(`- role: <@&${ROLE}>`, '- bots: false', '- greeting: not set')))
    expect(stored()).toEqual({ role: ROLE })

    // Each choice saves at once, once each.
    expect(await selects(pick('quiet', [CHANNEL, OTHER_CHANNEL, CHANNEL]))).toEqual(
      pickers(
        { quiet: [CHANNEL, OTHER_CHANNEL] },
        headingOf(`- role: <@&${ROLE}>`, '- bots: false', '- greeting: not set'),
      ),
    )
    expect(stored()).toEqual({ role: ROLE, quiet: [CHANNEL, OTHER_CHANNEL] })
    expect(await answer(interaction(GUILD, 'view'))).toBe(
      [
        '**/autorole** settings in this server:',
        `- role: <@&${ROLE}>`,
        '- bots: false',
        `- quiet: <#${CHANNEL}>, <#${OTHER_CHANNEL}>`,
        '- greeting: not set',
        '- extra: not set',
      ].join('\n'),
    )

    // Picking none clears the list.
    await selects(pick('quiet', []))
    expect(stored()).toEqual({ role: ROLE, quiet: [] })

    expect(
      await answer(interaction(GUILD, 'reset', [{ name: 'setting', type: 3, value: 'role' }])),
    ).toBe(
      [
        '**/autorole** settings in this server:',
        '- role: not set',
        '- bots: false',
        '- quiet: not set',
        '- greeting: not set',
        '- extra: not set',
      ].join('\n'),
    )

    expect(await answer(interaction(GUILD, 'reset'))).toBe(OFF)
    // Nothing of the server's is left, only what the feature declares.
    expect([...kv.keys()]).toEqual(['textile:settings'])
  })

  it('refuses a member without Manage Server, even when an admin let them see the command', async () => {
    const { answer, stored } = autorole()
    const unmanaged = { user: USER, permissions: '0', roles: [MOD] }

    expect(await answer(setRole(ROLE, unmanaged))).toBe(
      'You need Manage Server to configure /autorole.',
    )
    expect(await answer(pick('quiet', [CHANNEL], unmanaged))).toBe(
      'You need Manage Server to configure /autorole.',
    )
    expect(stored()).toBeNull()
  })

  // The site's panels run the same cases (apps/auth/test/servers.test.ts).
  it.each(SETTINGS_CASES)('answers $by, asking for $why', async (one) => {
    const { respond, stored } = autorole(JSON.stringify(SETTINGS_FEATURE))
    const { id, roles } = SETTINGS_SERVER.members[one.by]
    const caller = { user: { id }, permissions: MANAGE_GUILD, roles }
    const { asked, setting } = one

    const { data } = await respond(
      typeof asked === 'object'
        ? pick(setting, asked, caller)
        : interaction(
            GUILD,
            'set',
            [{ name: setting, type: OPTION_TYPES[typeof asked], value: asked }],
            caller,
          ),
    )

    // A refusal comes alone for the command, and above the selects for a pick.
    const said = data.content ?? String(data.components?.[0]?.content).split('\n\n')[0]
    if (one.refused === undefined) expect(stored()).toEqual({ [setting]: one.saved })
    else {
      expect(said).toBe(one.refused((role) => `<@&${SETTINGS_SERVER.roleIds[role]}>`))
      expect(stored()).toBeNull()
    }
  })

  it('records what its workflow declares, once, and again when that changes', async () => {
    const kv = new Map<string, string>()
    const writes: string[] = []
    const counted = Object.assign(kv, {
      set: (key: string, value: string) => {
        writes.push(key)
        return Map.prototype.set.call(kv, key, value) as typeof kv
      },
    })
    const recorded = () => JSON.parse(kv.get('textile:settings') ?? 'null')

    // Any event will do, even one that never touches the settings.
    await autorole(SETTINGS, counted).run(memberJoins(OTHER_GUILD))
    await autorole(SETTINGS, counted).run(memberJoins(OTHER_GUILD))
    expect(writes).toEqual(['textile:settings'])
    expect(recorded()).toMatchObject([
      {
        name: 'autorole',
        description: 'Give new members a role',
        settings: {
          role: { type: 'role', list: false, description: 'The role new members get' },
          bots: { type: 'boolean', default: false },
          greeting: { type: 'string', maxLength: 1500 },
        },
      },
    ])

    await autorole(
      `{ name: 'autorole', description: 'Give new members a role', settings: { role: { type: 'role', description: 'Which' } } }`,
      counted,
    ).run(memberJoins(OTHER_GUILD))
    expect(recorded()).toEqual([
      {
        name: 'autorole',
        description: 'Give new members a role',
        settings: { role: { type: 'role', list: false, description: 'Which' } },
      },
    ])
  })

  it('counts Manage Roles only from the member’s roles, never from a channel’s overwrites', async () => {
    const { answer, respond, stored } = autorole()
    // The command's channel grants HELPER Manage Roles, so the interaction reports it.
    const overwritten = { user: USER, permissions: MANAGE_GUILD_AND_ROLES, roles: [HELPER] }

    expect(await answer(setRole(ROLE, overwritten))).toBe('You need Manage Roles to choose roles.')
    expect(stored()).toBeNull()

    // Administrator, from a role, grants it.
    await respond(setRole(MOD, { user: USER, permissions: MANAGE_GUILD, roles: [ADMIN] }))
    expect(stored()).toEqual({ role: MOD })
  })

  it('checks every role picked before saving any, and shows what’s saved again', async () => {
    const { selects, stored } = autorole()
    const refused = `<@&${ADMIN}> isn't below your highest role, so you can't give it out.`

    expect(await selects(pick('extra', [ROLE, ADMIN]))).toEqual(
      pickers({}, headingOf(...UNSET), refused),
    )
    expect(stored()).toBeNull()

    expect(await selects(pick('extra', [ROLE]))).toEqual(
      pickers({ extra: [ROLE] }, headingOf(...UNSET)),
    )
    expect(stored()).toEqual({ extra: [ROLE] })
  })

  it('answers in one message, with long settings in a file, and refuses values past their length', async () => {
    const { reply, answer, selects, stored } = autorole()
    const greeting = 'Welcome! '.repeat(166)
    const channels = Array.from({ length: 25 }, (_, i) => `1234567890123456${10 + i}`)

    expect(
      await answer(
        interaction(GUILD, 'set', [{ name: 'greeting', type: 3, value: 'a'.repeat(1501) }]),
      ),
    ).toBe('greeting takes at most 1500 characters.')
    expect(stored()).toBeNull()

    expect(
      await selects(interaction(GUILD, 'set', [{ name: 'greeting', type: 3, value: greeting }])),
    ).toEqual(pickers({}, headingOf('- role: not set', '- bots: false', `- greeting: ${greeting}`)))
    await selects(pick('quiet', channels))
    const summary = [
      '**/autorole** settings in this server:',
      '- role: not set',
      '- bots: false',
      `- quiet: ${channels.map((id) => `<#${id}>`).join(', ')}`,
      `- greeting: ${greeting}`,
      '- extra: not set',
    ].join('\n')
    expect(summary.length).toBeGreaterThan(2000)
    expect(await reply(interaction(GUILD, 'view'))).toEqual({
      content: '**/autorole** settings in this server are in the attached file.',
      files: [['autorole-settings.md', summary]],
    })
    expect(stored()).toEqual({ greeting, quiet: channels })
  })

  it('keeps each server’s settings apart, and leaves the feature off where it isn’t set', async () => {
    const { run, respond, answer } = autorole()
    const addsRole = (guildId: string) => [
      'PUT',
      `/guilds/${guildId}/members/${NEWCOMER.id}/roles/${ROLE}`,
      undefined,
    ]

    expect(await run(memberJoins(GUILD))).toEqual([])
    await respond(setRole(ROLE))

    expect(await run(memberJoins(GUILD))).toEqual([addsRole(GUILD)])
    expect(await run(memberJoins(OTHER_GUILD))).toEqual([])
    expect(await answer(interaction(OTHER_GUILD, 'view'))).toBe(OFF)
  })
})
