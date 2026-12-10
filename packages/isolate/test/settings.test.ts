import { OperationCatalog } from '@mia-cx/discord-catalog'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { makeBroker } from '../src/broker.ts'
import { prepareScript } from '../src/bundle.ts'
import { type GatewayEvent, makeIsolateHost } from '../src/isolate-host.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }
const USER = { id: '456789012345678901', username: 'mia', discriminator: '0' }
const NEWCOMER = { id: '456789012345678902', username: 'new', discriminator: '0' }
const APPLICATION = '345678901234567890'
const GUILD = '223456789012345678'
const OTHER_GUILD = '223456789012345679'
const CHANNEL = '123456789012345678'
const OTHER_CHANNEL = '123456789012345679'
const ROLE = '523456789012345678'
const MANAGE_GUILD = '32'

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))

const SETTINGS = `{
  name: 'autorole',
  description: 'Give new members a role',
  settings: {
    role: { type: 'role', description: 'The role new members get' },
    bots: { type: 'boolean', default: false, description: 'Give bots the role too' },
    quiet: { type: 'channel', list: true, description: 'Channels to stay quiet in' },
  },
}`

/** Autorole, as an agent writes it with settings: nothing about any one server in its source. */
const AUTOROLE = `
import { Client, Events, GatewayIntentBits } from 'discord.js'
import { defineSettings } from 'textile'

const autorole = defineSettings(${SETTINGS})
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] })

client.on(Events.InteractionCreate, (interaction) => autorole.handle(interaction))
client.on(Events.GuildMemberAdd, async (member) => {
  const settings = await autorole.get(member.guild.id)
  if (settings?.role === undefined) return
  await member.roles.add(settings.role)
})
`

const interaction = (
  guildId: string,
  permissions: string,
  subcommand: string,
  options: ReadonlyArray<{ name: string; type: number; value: unknown }> = [],
): GatewayEvent => ({
  t: 'INTERACTION_CREATE',
  d: {
    id: '700000000000000001',
    application_id: APPLICATION,
    type: 2,
    token: 'interaction-token',
    version: 1,
    guild_id: guildId,
    channel_id: CHANNEL,
    channel: { id: CHANNEL, type: 0 },
    member: { user: USER, roles: [], permissions, joined_at: '2026-01-01T00:00:00.000Z' },
    app_permissions: '0',
    locale: 'en-US',
    entitlements: [],
    authorizing_integration_owners: {},
    data: {
      id: '800000000000000001',
      name: 'autorole',
      type: 1,
      options: [{ type: 1, name: subcommand, options }],
    },
  },
})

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

/** One bot's autorole workflow, with the KV store its runs share. */
const autorole = () => {
  const kv = new Map<string, string>()
  const run = async (event: GatewayEvent) => {
    const calls: Array<readonly [string, string, unknown]> = []
    const broker = makeBroker({
      operations: catalog.all,
      grants: { operations: [], families: ['interaction', 'webhook', 'role'], hosts: [] },
      interaction: {
        id: '700000000000000001',
        applicationId: APPLICATION,
        token: 'interaction-token',
      },
      discord: (call) => {
        calls.push([call.method, call.route, call.body])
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
      modules: await prepareScript(AUTOROLE),
      timeoutMs: 10_000,
      input: { event },
      broker,
    })
    expect(outcome).toMatchObject({ outcome: 'completed' })
    return calls
  }
  /** What the command answered, which only the member who ran it sees. */
  const answer = async (event: GatewayEvent) => {
    const calls = await run(event)
    expect(calls).toEqual([
      [
        'POST',
        '/interactions/700000000000000001/interaction-token/callback',
        {
          type: 4,
          data: expect.objectContaining({ flags: 64, allowed_mentions: { parse: [] } }),
        },
      ],
    ])
    const callback = calls[0]?.[2] as { data: { content: string } }
    return callback.data.content
  }
  return { kv, run, answer }
}

describe('defineSettings', () => {
  it('generates a command for members with Manage Server, in servers only', async () => {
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
          options: [
            { type: 8, name: 'role', description: 'The role new members get', required: false },
            { type: 5, name: 'bots', description: 'Give bots the role too', required: false },
            { type: 3, name: 'quiet', description: 'Channels to stay quiet in', required: false },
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
              ],
            },
          ],
        },
      ],
    })
  })

  it('views, sets, and resets a server’s settings', async () => {
    const { kv, answer } = autorole()
    const view = interaction(GUILD, MANAGE_GUILD, 'view')

    expect(await answer(view)).toBe(
      '/autorole is off in this server. Turn it on with `/autorole set`.',
    )

    expect(
      await answer(
        interaction(GUILD, MANAGE_GUILD, 'set', [
          { name: 'role', type: 8, value: ROLE },
          { name: 'quiet', type: 3, value: `<#${CHANNEL}>, ${OTHER_CHANNEL} <#${CHANNEL}>` },
        ]),
      ),
    ).toBe(
      [
        '**/autorole** settings in this server:',
        `- role: <@&${ROLE}>`,
        '- bots: false',
        `- quiet: <#${CHANNEL}>, <#${OTHER_CHANNEL}>`,
      ].join('\n'),
    )
    expect(JSON.parse(kv.get(`settings:autorole:${GUILD}`) ?? '')).toEqual({
      role: ROLE,
      quiet: [CHANNEL, OTHER_CHANNEL],
    })

    expect(
      await answer(
        interaction(GUILD, MANAGE_GUILD, 'set', [{ name: 'quiet', type: 3, value: 'general' }]),
      ),
    ).toBe("Couldn't read `general` as a channel for quiet.")

    expect(
      await answer(
        interaction(GUILD, MANAGE_GUILD, 'reset', [{ name: 'setting', type: 3, value: 'quiet' }]),
      ),
    ).toBe(
      [
        '**/autorole** settings in this server:',
        `- role: <@&${ROLE}>`,
        '- bots: false',
        '- quiet: not set',
      ].join('\n'),
    )

    expect(await answer(interaction(GUILD, MANAGE_GUILD, 'reset'))).toBe(
      '/autorole is off in this server. Turn it on with `/autorole set`.',
    )
    expect([...kv.keys()]).toEqual([])
  })

  it('refuses a member without Manage Server, even when an admin let them see the command', async () => {
    const { kv, answer } = autorole()

    expect(
      await answer(interaction(GUILD, '0', 'set', [{ name: 'role', type: 8, value: ROLE }])),
    ).toBe('You need Manage Server to configure /autorole.')
    expect([...kv.keys()]).toEqual([])
  })

  it('keeps each server’s settings apart, and leaves the feature off where it isn’t set', async () => {
    const { run, answer } = autorole()
    const addsRole = (guildId: string) => [
      'PUT',
      `/guilds/${guildId}/members/${NEWCOMER.id}/roles/${ROLE}`,
      undefined,
    ]

    expect(await run(memberJoins(GUILD))).toEqual([])
    await answer(interaction(GUILD, MANAGE_GUILD, 'set', [{ name: 'role', type: 8, value: ROLE }]))

    expect(await run(memberJoins(GUILD))).toEqual([addsRole(GUILD)])
    expect(await run(memberJoins(OTHER_GUILD))).toEqual([])
    expect(await answer(interaction(OTHER_GUILD, MANAGE_GUILD, 'view'))).toBe(
      '/autorole is off in this server. Turn it on with `/autorole set`.',
    )
  })
})
