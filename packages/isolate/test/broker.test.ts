import { OperationCatalog } from '@mia-cx/discord-catalog'
import { Effect } from 'effect'
import { expect, it, vi } from 'vitest'
import { makeBroker } from '../src/broker.ts'

const catalog = await Effect.runPromise(Effect.provide(OperationCatalog, OperationCatalog.layer))

const setPresence = (activity: Record<string, unknown>) =>
  new Request('https://gateway.textile.internal/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      op: 3,
      d: { since: null, afk: false, status: 'online', activities: [activity] },
    }),
  })

it.each([
  [{ name: 'tests', type: 0 }, { name: 'tests', type: 0 }, 'a presence discord.js sends'],
  [
    { name: 'tests', type: 1, url: 'https://twitch.tv/x', emoji: { id: 1 } },
    { name: 'tests', type: 1, url: 'https://twitch.tv/x' },
    'fields discord.js never sends are dropped',
  ],
  [
    { name: 'x'.repeat(16_000), type: 0 },
    undefined,
    'too large: Discord would close the connection',
  ],
  [{ name: 'tests', type: 99 }, undefined, 'an activity type Discord does not define'],
  [{ name: 'tests', type: 1, url: 123 }, undefined, 'a URL that is not a string'],
])('forwards setPresence(%o) as %o: %s', async (activity, forwarded) => {
  const updatePresence = vi.fn(async () => {})
  const broker = makeBroker({
    operations: catalog.all,
    grants: { operations: [], families: [], hosts: [] },
    discord: () => Effect.die('unused'),
    updatePresence,
    onDenied: () => {},
  })

  const response = await broker(setPresence(activity))

  expect(response.status).toBe(forwarded === undefined ? 403 : 204)
  expect(updatePresence.mock.calls).toEqual(
    forwarded === undefined
      ? []
      : [[{ since: null, afk: false, status: 'online', activities: [forwarded] }]],
  )
})

const CHANNEL = '123456789012345678'
const files = () => {
  const form = new FormData()
  form.append('files[0]', new Blob(['bytes']), 'a.png')
  return form
}

it.each([
  ['an operation that takes no files', `channels/${CHANNEL}`, 'PATCH', files(), 'takes no files'],
  [
    'a form without a file',
    `channels/${CHANNEL}/messages`,
    'POST',
    (() => {
      const form = new FormData()
      form.append('payload_json', '{"content":"hi"}')
      return form
    })(),
    'at least one file',
  ],
  [
    'a malformed multipart body',
    `channels/${CHANNEL}/messages`,
    'POST',
    'not multipart',
    'malformed',
  ],
])('refuses an upload to %s', async (_, path, method, body, reason) => {
  const discord = vi.fn(() => Effect.die('sent'))
  const broker = makeBroker({
    operations: catalog.all,
    grants: { operations: [], families: ['channel', 'message'], hosts: [] },
    discord,
    onDenied: () => {},
  })
  const request = new Request(`https://discord.com/api/v10/${path}`, { method, body })
  const headers =
    typeof body === 'string'
      ? { 'content-type': 'multipart/form-data; boundary=x' }
      : Object.fromEntries(request.headers)

  const response = await broker(new Request(request, { headers }))

  expect(response.status).toBe(403)
  expect(((await response.json()) as { message: string }).message).toContain(reason)
  expect(discord).not.toHaveBeenCalled()
})

const PERSON = { id: '456789012345678901' }

it.each([
  ['an agent the grants name', 'helper', { kind: 'join' }, undefined],
  [
    'an event by the person whose message the run handles',
    'helper',
    { author: PERSON, content: 'fix the build' },
    undefined,
  ],
  ['an agent the grants leave out', 'other', { kind: 'join' }, 'grants.agents'],
  [
    'an event that names someone else as its author',
    'helper',
    { author: { id: '567890123456789012' }, content: 'fix the build' },
    'author',
  ],
  ['an event with no author where one belongs', 'helper', { author: null }, 'author'],
])('decides on %s before the agent hears of it', async (_, name, event, reason) => {
  const deliver = vi.fn(async () => 'taken' as const)
  const broker = makeBroker({
    operations: catalog.all,
    grants: { operations: [], families: [], hosts: [], agents: ['helper'] },
    personId: PERSON.id,
    discord: () => Effect.die('unused'),
    agents: { deliver },
    onDenied: () => {},
  })

  const response = await broker(
    new Request('https://agents.textile.internal/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, event }),
    }),
  )

  const answer = (await response.json()) as { message?: string }
  if (reason === undefined) {
    expect(answer).toEqual({ delivery: 'taken' })
    expect(deliver).toHaveBeenCalledWith(name, event)
  } else {
    expect(response.status).toBe(403)
    expect(answer.message).toContain(reason)
    expect(deliver).not.toHaveBeenCalled()
  }
})

it.each([
  ['canary.discord.com', false, 'Discord’s other releases answer its API too'],
  ['ptb.discord.com', false, 'as this one does'],
  ['discordapp.com', false, 'and so does its older domain'],
  ['canary.discordapp.com', false, 'with its releases'],
  ['discord.com.', false, 'a trailing dot names the same host'],
  ['cdn.discordapp.com', true, 'attachments and avatars are only files'],
  ['status.discord.com', true, 'the status page is not the API'],
  ['notdiscord.com', true, 'someone else’s host with a similar name'],
])('lets a run that was granted %s reach it: %s, since %s', async (host, reached) => {
  const egress = vi.fn(async () => new Response('reached'))
  const broker = makeBroker({
    operations: catalog.all,
    grants: { operations: [], families: [], hosts: [host] },
    discord: () => Effect.die('unused'),
    egress,
    onDenied: () => {},
  })

  const response = await broker(new Request(`https://${host}/api/v10/users/@me`))

  expect(response.status).toBe(reached ? 200 : 403)
  expect(egress).toHaveBeenCalledTimes(reached ? 1 : 0)
})
