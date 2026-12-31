import { createServer, type Socket, connect as tcp } from 'node:net'
import { connectStorage, type VoiceOptOutChange } from '@textile/storage'
import { storageServer } from '@textile/storage/testing'
import { afterEach, expect, it, vi } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const USER_ID = '158533742254751744'
/** The click that opted them out. */
const CLICK_ID = '900000000000000001'

/** A TCP relay to `target` whose connections can all be cut, as a network failure would. */
const relay = async (target: URL) => {
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    const upstream = tcp(Number(target.port), target.hostname)
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from)
      from.pipe(to)
      from.on('error', () => to.destroy())
      from.on('close', () => {
        sockets.delete(from)
        to.destroy()
      })
    }
  })
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('relay has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    cut: () => {
      for (const socket of sockets) socket.destroy()
    },
    close: () => {
      for (const socket of sockets) socket.destroy()
      return new Promise((closed) => server.close(closed))
    },
  }
}

it("hears other processes' opt-outs, and listens again once its connection is cut", async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const link = await relay(new URL(server.connection.url))
  cleanup.push(link.close)
  // Two bot hosts sharing the storage Worker; the reader's connection can be cut.
  const writer = await server.connect()
  const reader = await connectStorage({ ...server.connection, url: link.url })
  cleanup.push(writer.close, reader.close)
  const changes: VoiceOptOutChange[] = []
  const lost: string[] = []
  let live = 0
  cleanup.push(
    await reader.watch({
      optOutChanged: (change) => changes.push(change),
      botChanged: () => {},
      live: () => {
        live += 1
      },
      lost: (error) => lost.push(error.message),
    }),
  )
  await vi.waitFor(() => expect(live).toBe(1))

  await writer.setVoiceOptOut({ everywhere: true }, USER_ID, true, CLICK_ID)
  await vi.waitFor(() =>
    expect(changes).toContainEqual({
      scope: { everywhere: true },
      userId: USER_ID,
      optedOut: true,
    }),
  )

  link.cut()
  await vi.waitFor(() => expect(lost).toHaveLength(1))
  await vi.waitFor(() => expect(live).toBe(2))

  const scope = { botId: '345678901234567890', guildId: '234567890123456789' }
  await writer.setVoiceOptOut(scope, USER_ID, true, CLICK_ID)
  await vi.waitFor(() => expect(changes).toContainEqual({ scope, userId: USER_ID, optedOut: true }))
  expect(await reader.voiceOptedOut(scope.botId, scope.guildId, USER_ID)).toBe(true)
})

it('drops a person before their opt-out is stored and after, then has hosts look again', async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const storage = await server.connect()
  cleanup.push(storage.close)
  const changes: VoiceOptOutChange[] = []
  let live = false
  cleanup.push(
    await storage.watch({
      optOutChanged: (change) => changes.push(change),
      botChanged: () => {},
      live: () => {
        live = true
      },
      lost: () => {},
    }),
  )
  await vi.waitFor(() => expect(live).toBe(true))
  const scope = { botId: '345678901234567891', guildId: '234567890123456789' }

  const drop = { scope, userId: USER_ID, optedOut: true }
  const look = { scope, userId: USER_ID, optedOut: false }

  // The second undo is a retry of one whose announcement hosts never heard.
  await storage.setVoiceOptOut(scope, USER_ID, true, CLICK_ID)
  await storage.setVoiceOptOut(scope, USER_ID, false, CLICK_ID)
  await storage.setVoiceOptOut(scope, USER_ID, false, CLICK_ID)
  await vi.waitFor(() => expect(changes).toHaveLength(5))
  expect(changes).toEqual([drop, drop, look, look, look])
})

it('turns away a bot host without the storage secret', async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  await expect(connectStorage({ ...server.connection, secret: 'wrong' })).rejects.toThrow(/401/)
})
