import { OperationCatalog } from '@mia-cx/discord-catalog'
import type { DiscordRequest } from '@textile/discord-api/relay'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { makeBroker } from '../src/broker.ts'
import {
  checkOperation,
  type ForwardedInteraction,
  matchOperation,
  type ScriptGrants,
} from '../src/grants.ts'

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))

const grants: ScriptGrants = {
  operations: ['delete_message', 'update_my_user', 'execute_webhook', 'get_my_oauth2_application'],
  families: ['message', 'channel', 'interaction'],
  hosts: [],
}

/** The interaction the run received: its ID, its application's ID, and its token. */
const interaction: ForwardedInteraction = { id: '10', applicationId: '20', token: 'tok' }

describe('script grants', () => {
  it.each([
    ['GET', '/channels/1/messages/2', 'get_message', true, 'a family grants reads'],
    ['POST', '/channels/1/messages', 'create_message', true, 'a family grants writes'],
    ['DELETE', '/channels/1', 'delete_channel', false, 'a family never grants a destructive call'],
    ['DELETE', '/channels/1/messages/2', 'delete_message', true, 'a named destructive call runs'],
    ['PATCH', '/users/@me', 'update_my_user', true, 'a named admin call runs'],
    ['GET', '/guilds/1', 'get_guild', false, 'an ungranted family is refused'],
    [
      'POST',
      '/webhooks/1/token',
      'execute_webhook',
      false,
      "another webhook's token route is refused even if named",
    ],
    ['POST', '/interactions/10/tok/callback', 'create_interaction_response', true, 'replies'],
    [
      'POST',
      '/interactions/11/other/callback',
      'create_interaction_response',
      false,
      "another interaction's token is refused",
    ],
    ['POST', '/webhooks/20/tok', 'execute_webhook', true, 'a named follow-up runs'],
    [
      'PATCH',
      '/webhooks/20/tok/messages/@original',
      'update_original_webhook_message',
      false,
      'an interaction reply still needs its grant',
    ],
    ['GET', '/oauth2/applications/@me', 'get_my_oauth2_application', false, 'credentials stay out'],
    [
      'POST',
      '/channels/1/messages/bulk-delete',
      'bulk_delete_messages',
      false,
      'literal beats param',
    ],
    ['GET', '/users/@me', 'get_my_user', false, '@me beats {user_id}'],
  ])('%s %s is %s: allowed %s (%s)', (method, path, operationId, allowed) => {
    const operation = matchOperation(catalog.all, method, path)
    expect(operation?.operationId).toBe(operationId)
    expect(operation && checkOperation(grants, operation, path, interaction).allowed).toBe(allowed)
  })

  it('needs a named grant to remove users from an invite in bulk, as for one user', () => {
    const invites: ScriptGrants = { operations: [], families: ['invite'], hosts: [] }
    for (const [method, path, operationId] of [
      ['POST', '/invites/abc/target-users/bulk-delete', 'bulk_remove_invite_target_users'],
      ['DELETE', '/invites/abc/target-users/1', 'remove_invite_target_user'],
    ] as const) {
      const operation = matchOperation(catalog.all, method, path)
      expect(operation?.operationId).toBe(operationId)
      expect(operation?.risk).toBe('destructive')
      if (operation === undefined) continue
      expect(checkOperation(invites, operation, path, interaction).allowed).toBe(false)
      const named = { ...invites, operations: [operationId] }
      expect(checkOperation(named, operation, path, interaction).allowed).toBe(true)
    }
  })

  it('matches no operation for an uncataloged route', () => {
    expect(matchOperation(catalog.all, 'GET', '/gateway/bot/extra')).toBeUndefined()
  })
})

/** A grant of one operation, or of one family. */
const byOperation = (id: string): ScriptGrants => ({ operations: [id], families: [], hosts: [] })
const byFamily = (family: string): ScriptGrants => ({
  operations: [],
  families: [family],
  hosts: [],
})

/** Sends one call through a broker holding `grants`, and returns what reached Discord. */
const brokered = async (grants: ScriptGrants, method: string, path: string, body?: unknown) => {
  const replayed: DiscordRequest[] = []
  const broker = makeBroker({
    operations: catalog.all,
    grants,
    discord: (call) => {
      replayed.push(call)
      return Effect.succeed({})
    },
    onDenied: () => {},
  })
  const response = await broker(
    new Request(`https://discord.com/api/v10${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }),
  )
  return { status: response.status, replayed }
}

describe('what a bot commonly needs', () => {
  // Families grant reads and writes; destructive and admin operations are granted by name.
  it.each([
    ['POST', '/guilds/1/roles', 'create_guild_role', byFamily('role')],
    ['PATCH', '/guilds/1/roles/2', 'update_guild_role', byFamily('role')],
    ['DELETE', '/guilds/1/roles/2', 'delete_guild_role', byOperation('delete_guild_role')],
    ['PUT', '/guilds/1/members/3/roles/2', 'add_guild_member_role', byFamily('role')],
    [
      'DELETE',
      '/guilds/1/members/3/roles/2',
      'delete_guild_member_role',
      byOperation('delete_guild_member_role'),
    ],
    ['PUT', '/channels/4/permissions/2', 'set_channel_permission_overwrite', byFamily('channel')],
    [
      'DELETE',
      '/channels/4/permissions/2',
      'delete_channel_permission_overwrite',
      byOperation('delete_channel_permission_overwrite'),
    ],
    ['POST', '/channels/4/webhooks', 'create_webhook', byFamily('channel')],
    [
      'POST',
      '/applications/5/emojis',
      'create_application_emoji',
      byOperation('create_application_emoji'),
    ],
    ['GET', '/applications/5/emojis', 'list_application_emojis', byFamily('emoji')],
    [
      'DELETE',
      '/applications/5/emojis/6',
      'delete_application_emoji',
      byOperation('delete_application_emoji'),
    ],
    ['GET', '/channels/4/polls/7/answers/1', 'get_answer_voters', byFamily('poll')],
    ['POST', '/channels/4/polls/7/expire', 'poll_expire', byFamily('poll')],
    ['GET', '/applications/5/entitlements', 'get_entitlements', byFamily('entitlement')],
    [
      'POST',
      '/applications/5/entitlements/8/consume',
      'consume_entitlement',
      byFamily('entitlement'),
    ],
    [
      'POST',
      '/guilds/1/soundboard-sounds',
      'create_guild_soundboard_sound',
      byFamily('soundboard'),
    ],
    ['POST', '/channels/4/send-soundboard-sound', 'send_soundboard_sound', byFamily('channel')],
  ])('%s %s runs as %s with only its grant', async (method, path, operationId, grants) => {
    expect(matchOperation(catalog.all, method, path)?.operationId).toBe(operationId)

    const allowed = await brokered(grants, method, path)
    expect(allowed.status).toBe(200)
    expect(allowed.replayed.map((call) => `${call.method} ${call.route}`)).toEqual([
      `${method} ${path}`,
    ])

    const refused = await brokered({ operations: [], families: [], hosts: [] }, method, path)
    expect(refused.status).toBe(403)
    expect(refused.replayed).toEqual([])
  })

  it('registers a PRIMARY_ENTRY_POINT command, granted by name', async () => {
    const command = { name: 'launch', type: 4, handler: 2 }
    const { status, replayed } = await brokered(
      byOperation('create_application_command'),
      'POST',
      '/applications/5/commands',
      command,
    )
    expect(status).toBe(200)
    expect(replayed).toEqual([
      expect.objectContaining({ route: '/applications/5/commands', body: command }),
    ])

    const family = await brokered(byFamily('application'), 'POST', '/applications/5/commands')
    expect(family.status).toBe(403)
  })
})
