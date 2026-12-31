import { OperationCatalog } from '@mia-cx/discord-catalog'
import { Effect } from 'effect'
import { expect, it } from 'vitest'
import { validateBody } from '../src/dispatch/validate.ts'

const catalog = Effect.runSync(Effect.provide(OperationCatalog, OperationCatalog.layer))
const ID = '123456789012345678'
const OTHER_ID = '223456789012345678'

/** Whether `body` may be sent to `operationId`, as the API tools check it first. */
const validated = async (operationId: string, body: unknown) => {
  const op = await Effect.runPromise(catalog.get(operationId))
  const schema = await Effect.runPromise(catalog.bodySchema(operationId))
  return Effect.runPromise(Effect.result(validateBody(op, body, schema)))
}

it.each([
  ['bulk_delete_messages', { messages: ID }, 'body.messages: must be array'],
  ['update_guild_member', { roles: 'Mods' }, 'body.roles: must be array,null'],
  ['create_webhook', {}, "body: must have required property 'name'"],
])('refuses a mistaken body of %s, which the spec writes inline', async (id, body, issue) => {
  expect(await validated(id, body)).toMatchObject({
    _tag: 'Failure',
    failure: { issues: expect.arrayContaining([issue]) },
  })
})

it.each([
  // Permission bitfields as Discord documents and returns them, which its spec has as integers.
  ['a role', 'create_guild_role', { name: 'Mods', permissions: '8' }],
  ['an overwrite', 'set_channel_permission_overwrite', { type: 0, allow: '1024', deny: '0' }],
  [
    'commands',
    'bulk_set_application_commands',
    [{ name: 'ban', description: 'Ban someone', default_member_permissions: '4' }],
  ],
  [
    'a channel with overwrites',
    'update_channel',
    { permission_overwrites: [{ id: OTHER_ID, type: 0, allow: '1024', deny: '0' }] },
  ],
  // Its spec gives this field an empty list of allowed values.
  ['an answer to a join request', 'action_guild_join_request', { action: 'APPROVED' }],
  // Formats Discord reads more loosely than their standards.
  [
    'a timeout without a time zone',
    'update_guild_member',
    { communication_disabled_until: '2027-01-01T10:00:00' },
  ],
  [
    'a link outside ASCII',
    'execute_webhook',
    { embeds: [{ title: 'Köln', url: 'https://de.wikipedia.org/wiki/Köln' }] },
  ],
  // One of several kinds of body.
  ['a thread', 'create_thread', { name: 'plans', type: 11 }],
  ['a forum post', 'create_thread', { name: 'plans', message: { content: 'hi' } }],
  ['an interaction answer', 'create_interaction_response', { type: 5, data: { flags: 64 } }],
])('accepts %s that Discord accepts', async (_, id, body) => {
  expect(await validated(id, body)).toMatchObject({ _tag: 'Success' })
})
