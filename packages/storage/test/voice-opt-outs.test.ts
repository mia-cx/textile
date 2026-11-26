import { createServer, type Socket, connect as tcp } from 'node:net'
import { connectStorage, type VoiceOptOutChange } from '@discord-mcp/storage'
import { storageServer } from '@discord-mcp/storage/testing'
import { afterEach, expect, it, vi } from 'vitest'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const USER_ID = '158533742254751744'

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
    await reader.watchVoiceOptOuts({
      changed: (change) => changes.push(change),
      live: () => {
        live += 1
      },
      lost: (error) => lost.push(error.message),
    }),
  )
  await vi.waitFor(() => expect(live).toBe(1))

  await writer.setVoiceOptOut({ everywhere: true }, USER_ID, true)
  await vi.waitFor(() =>
    expect(changes.at(-1)).toEqual({
      scope: { everywhere: true },
      userId: USER_ID,
      optedOut: true,
    }),
  )

  link.cut()
  await vi.waitFor(() => expect(lost).toHaveLength(1))
  await vi.waitFor(() => expect(live).toBe(2))

  const scope = { botId: '345678901234567890', guildId: '234567890123456789' }
  await writer.setVoiceOptOut(scope, USER_ID, true)
  await vi.waitFor(() => expect(changes.at(-1)).toEqual({ scope, userId: USER_ID, optedOut: true }))
  expect(await reader.voiceOptedOut(scope.botId, scope.guildId, USER_ID)).toBe(true)
})

it('announces each opt-out and undo once stored, again on a retry', async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  const storage = await server.connect()
  cleanup.push(storage.close)
  const changes: VoiceOptOutChange[] = []
  let live = false
  cleanup.push(
    await storage.watchVoiceOptOuts({
      changed: (change) => changes.push(change),
      live: () => {
        live = true
      },
      lost: () => {},
    }),
  )
  await vi.waitFor(() => expect(live).toBe(true))
  const scope = { botId: '345678901234567891', guildId: '234567890123456789' }

  const optOut = { scope, userId: USER_ID, optedOut: true }
  const undo = { scope, userId: USER_ID, optedOut: false }

  // An opt-out is announced before it is stored and after; an undo, after. The second undo is a
  // retry of one whose announcement hosts never heard.
  await storage.setVoiceOptOut(scope, USER_ID, true)
  await storage.setVoiceOptOut(scope, USER_ID, false)
  await storage.setVoiceOptOut(scope, USER_ID, false)
  await vi.waitFor(() => expect(changes).toHaveLength(4))
  expect(changes).toEqual([optOut, optOut, undo, undo])
})

it('turns away a bot host without the storage secret', async () => {
  const server = await storageServer()
  cleanup.push(server.close)
  await expect(connectStorage({ ...server.connection, secret: 'wrong' })).rejects.toThrow(/401/)
})
