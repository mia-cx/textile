import {
  createHandoff,
  ownerOf as hostsOwnerOf,
  tokenMark as hostsTokenMark,
} from '@textile/bot-host'
import { expect, it } from 'vitest'
import { botIdFromToken, handoffSealer, ownerOf, tokenMark } from '../src/hosts.ts'

/** Central and bot hosts must agree on each of these, or a request reaches a host that refuses it. */
const HOSTS = [
  'http://textile-bot-host-0.textile-bot-host.textile-staging.svc.cluster.local:3000',
  'http://textile-bot-host-1.textile-bot-host.textile-staging.svc.cluster.local:3000',
  'http://textile-bot-host-2.textile-bot-host.textile-staging.svc.cluster.local:3000',
]
const SECRET = 'a-bot-host-secret-of-at-least-32-characters'

it('picks the owner bot hosts pick, for every bot', async () => {
  const bots = Array.from({ length: 200 }, (_, at) => String(345678901234567890n + BigInt(at)))
  const owners = await Promise.all(bots.map((bot) => ownerOf(HOSTS, bot)))
  expect(owners).toEqual(bots.map((bot) => hostsOwnerOf(HOSTS, bot)))
  // Every host owns some, so the comparison above covers each.
  expect(new Set(owners)).toEqual(new Set(HOSTS))
})

it('seals tokens that bot hosts open, for that bot only', async () => {
  const seal = handoffSealer(SECRET)
  const sealed = await seal('345678901234567890', 'private-bot-token')
  const handoff = createHandoff(SECRET)
  expect(handoff.open('345678901234567890', sealed)).toBe('private-bot-token')
  expect(() => handoff.open('456789012345678901', sealed)).toThrow()
  expect(() => createHandoff(`${SECRET}-rotated`).open('345678901234567890', sealed)).toThrow()
})

it('marks tokens as storage marks them', async () => {
  expect(await tokenMark('private-bot-token')).toBe(hostsTokenMark('private-bot-token'))
})

it('reads the bot ID from a bot token, and nothing from anything else', () => {
  const id = '345678901234567890'
  expect(botIdFromToken(`${Buffer.from(id).toString('base64')}.G1x2y3.signature`)).toBe(id)
  expect(botIdFromToken('not-a-token')).toBeUndefined()
  expect(botIdFromToken(`${Buffer.from('nope').toString('base64')}.a.b`)).toBeUndefined()
})
