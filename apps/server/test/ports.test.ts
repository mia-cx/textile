import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'

/** The ports `reservedPort` draws next, in order; then it draws as usual. */
const draws = vi.hoisted((): number[] => [])
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>()
  return {
    ...crypto,
    randomInt: (min: number, max: number) => draws.shift() ?? crypto.randomInt(min, max),
  }
})

/**
 * A `reservedPort` of the test's own, with nothing handed out yet. The OS can give a later test a
 * port an earlier one was handed, which a shared `reservedPort` would rightly refuse.
 */
const fresh = async () => {
  vi.resetModules()
  return (await import('./support/ports.ts')).reservedPort
}

const listening: Server[] = []
afterEach(() => {
  draws.length = 0
  for (const server of listening.splice(0)) server.close()
})

/** A port this test holds until it ends. */
const held = async () => {
  const server = createServer().listen(0, '127.0.0.1')
  listening.push(server)
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

/** `count` distinct ports that were free a moment ago: held together, so the OS can't repeat one. */
const free = async (count: number) => {
  const servers = Array.from({ length: count }, () => createServer().listen(0, '127.0.0.1'))
  await Promise.all(servers.map((server) => once(server, 'listening')))
  const ports = servers.map((server) => (server.address() as AddressInfo).port)
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  return ports
}

it('skips a port something else holds', async () => {
  const reservedPort = await fresh()
  const taken = await held()
  const [open = 0] = await free(1)
  draws.push(taken, open)
  expect(await reservedPort()).toBe(open)
})

it('never hands out one port twice', async () => {
  const reservedPort = await fresh()
  const [first = 0, second = 0] = await free(2)
  draws.push(first, first, second)
  expect(await reservedPort()).toBe(first)
  expect(await reservedPort()).toBe(second)
})
