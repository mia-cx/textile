import { once } from 'node:events'
import { createServer, type IncomingMessage } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createBotRuntimes, createTokenVault } from '@textile/bot-host'
import {
  DAVE_MAGIC_MARKER,
  FAKE_VOICE_CHANNEL_ID,
  FAKE_VOICE_MEMBER_ID,
  fakeGateway,
  fakeVoiceServer,
  manualClock,
} from '@textile/bot-host/testing'
import { DiscordRest } from '@textile/discord-api'
import { inMemoryStorage } from '@textile/storage/testing'
import { Effect, Layer } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createBotLimiters, createRelay, createTokenCheck } from '../src/relay.ts'
import { createBotHost, forwardToBotHosts, forwardVoiceToBotHosts } from '../src/tiers.ts'
import { createVoiceUpgrade } from '../src/voice.ts'
import { BOT_ID, botToken, config, discordOAuth, executor, login } from './login-fixture.ts'

const GUILD_ID = '456789012345678901'
const TOKEN = botToken()
const SECRET = 'test-bot-host-secret-0123456789abcdef'
const SILENCE = Buffer.from([0xf8, 0xff, 0xfe])

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

interface Tier {
  readonly fetch: (request: Request) => Promise<Response>
  readonly upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void
}

/** A local port that serves a tier's requests and upgrades, as the server binary does. */
const serve = async () => {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(
    () => server.closeAllConnections(),
    () => server.close(),
  )
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    port: (server.address() as AddressInfo).port,
    use: (tier: Tier) => {
      const handle = toNodeHandler(tier)
      server.on('request', (request, response) => {
        void handle(
          {
            method: request.method ?? 'GET',
            url: request.url ?? '/',
            headers: request.headers,
            [Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
          },
          response,
        )
      })
      server.on('upgrade', tier.upgrade)
    },
  }
}

/**
 * Central in front of the one bot host that owns the bot, each on a local port, with bot hosting
 * on fake Discord. Agents reach only central. The host checks an open socket's client grant every
 * few milliseconds, and `storageState.down` has it unable to.
 */
const start = async () => {
  const storage = await inMemoryStorage()
  const voiceServer = await fakeVoiceServer()
  const gateway = await fakeGateway(undefined, { botId: BOT_ID, endpoint: voiceServer.endpoint })
  const bots = createBotRuntimes({
    vault: createTokenVault(Buffer.alloc(32, 1), storage),
    storage,
    clock: manualClock(),
    log: () => {},
    self: 'bot-host-0',
    discordFetch: gateway.discordFetch(),
  })
  cleanup.push(storage.close, voiceServer.close, gateway.close, bots.close)
  const restLayer = () =>
    Layer.succeed(DiscordRest)({
      raw: undefined as never,
      request: () => Effect.succeed({ id: BOT_ID, bot: true }),
    })
  const rest = { timeoutMs: 1000, retries: 0, maxRateLimitWaitMs: 1000 }

  const storageState = { down: false, checks: 0 }
  /** Whom Discord names as managing the bot. */
  const managers = new Set<string>()
  const host = await serve()
  const members = { hosts: [host.url], secret: SECRET }
  host.use(
    createBotHost({ ...members, self: host.url }, executor(restLayer, { bots }), {
      bots,
      upgrade: createVoiceUpgrade({
        bots,
        checkToken: createTokenCheck({ rest, restLayer, limiters: createBotLimiters(rest) }),
        grantStands: async (grantId, userId) => {
          storageState.checks++
          if (storageState.down) return undefined
          // Undefined when storage can't answer, as bin.ts has it: a check can outlast the storage
          // a test ends with.
          return storage.useClientGrant(grantId, userId).catch(() => undefined)
        },
        manages: async (_, userId) => managers.has(userId),
        allows: async (userId) =>
          storageState.down ? undefined : storage.isAllowedUser(userId).catch(() => undefined),
        grantCheckMs: 20,
      }),
    }),
  )
  const central = await serve()
  const relay = createRelay(
    { ...config, allowedHosts: [] },
    forwardToBotHosts(members),
    discordOAuth().fetch,
    { upgrade: forwardVoiceToBotHosts(members) },
  )
  central.use(relay)
  const { tokens } = await login(relay)
  const headers = { authorization: `Bearer ${tokens.access_token}`, 'x-discord-bot-token': TOKEN }

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const response = await relay.fetch(
      new Request('https://relay.test/mcp', {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-method': 'tools/call',
          'mcp-name': name,
          'mcp-protocol-version': '2026-07-28',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      }),
    )
    return (await response.json()).result.structuredContent
  }

  /** Open the voice socket the way an agent does; resolves with the socket or the refusal. */
  const openSocket = (
    query: string,
    socketHeaders: Record<string, string> = headers,
    port = central.port,
  ) =>
    new Promise<WebSocket | number>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/voice?${query}`, {
        headers: socketHeaders,
      })
      socket.on('open', () => resolve(socket))
      socket.on('unexpected-response', (_, response) => resolve(response.statusCode ?? 0))
      socket.on('error', () => {})
      cleanup.push(() => socket.terminate())
    })

  /** Send a raw upgrade request that no URL can hold to a tier; resolves when it ends. */
  const upgradeMalformed = async (port: number, target: string, hostHeader: string) => {
    const socket = connect(port, '127.0.0.1')
    await once(socket, 'connect')
    socket.end(
      `GET ${target} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: Upgrade\r\n` +
        'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    socket.resume()
    await once(socket, 'close')
  }
  const upgradeWithBadUrls = async () => {
    await upgradeMalformed(central.port, '/voice', '[')
    await upgradeMalformed(host.port, '//[', 'localhost')
  }

  /**
   * Open the voice socket on the bot host as central on Cloudflare does, for `userId`'s agent, which
   * sent the bot's token unless `named` says central named the bot instead.
   */
  const openAsCentral = (
    query: string,
    userId: string,
    grantId: string,
    named: Record<string, string> = { 'x-discord-bot-token': TOKEN },
  ) =>
    openSocket(
      query,
      {
        authorization: `Bearer ${SECRET}`,
        ...named,
        'x-discord-mcp-actor': userId,
        'x-discord-mcp-grant': grantId,
      },
      host.port,
    )

  return {
    callTool,
    openSocket,
    openAsCentral,
    upgradeWithBadUrls,
    voiceServer,
    gateway,
    storage,
    storageState,
    managers,
  }
}

describe('the voice socket', () => {
  it('relays audio both ways through central after joining, until the bot leaves', async () => {
    const { callTool, openSocket, voiceServer, gateway } = await start()
    const joined = await callTool('discord_voice_join', {
      guildId: GUILD_ID,
      channelId: FAKE_VOICE_CHANNEL_ID,
      receive: true,
      notice: 'I transcribe this call.',
    })
    expect(joined.data).toEqual({ socket: `/voice?guild_id=${GUILD_ID}`, receiving: true })
    expect(gateway.rest).toMatchObject([
      { body: { content: expect.stringMatching(/^I transcribe this call\.\nYou can opt out/) } },
    ])
    await vi.waitFor(() =>
      expect(voiceServer.received).toContainEqual({ op: 23, d: { transition_id: 1 } }),
    )

    const socket = await openSocket(`guild_id=${GUILD_ID}&codec=opus`)
    if (typeof socket === 'number') throw new Error(`refused with ${socket}`)
    const heard: Buffer[] = []
    socket.on('message', (data: Buffer, isBinary) => {
      if (isBinary) heard.push(data)
    })
    // The member is relayed once the bot host has checked their opt-out.
    const spoken = Buffer.from([0xfc, 1, 2, 3])
    await vi.waitFor(async () => {
      await voiceServer.speak(FAKE_VOICE_MEMBER_ID, [spoken])
      expect(heard.length).toBeGreaterThan(0)
    })
    expect(heard[0]?.readBigUInt64BE(0).toString()).toBe(FAKE_VOICE_MEMBER_ID)
    expect(heard[0]?.subarray(8)).toEqual(spoken)

    for (let index = 0; index < 5; index++) socket.send(Buffer.from([0xfc, 0xff, 0xfe, index]))
    await vi.waitFor(() =>
      expect(voiceServer.packets.filter((packet) => !packet.equals(SILENCE))).toHaveLength(5),
    )
    for (const packet of voiceServer.packets.filter((packet) => !packet.equals(SILENCE))) {
      expect(packet.subarray(-2)).toEqual(DAVE_MAGIC_MARKER)
    }

    const closed = once(socket, 'close')
    expect((await callTool('discord_voice_leave', { guildId: GUILD_ID })).data).toEqual({
      left: true,
    })
    expect(((await closed) as [number])[0]).toBe(1000)
  })

  it("closes a revoked agent's open socket, but not one whose revocation storage can't tell yet", async () => {
    const { callTool, openAsCentral, storage, storageState } = await start()
    const userId = '234567890123456789'
    const agent = { userId, clientId: 'client', clientName: 'Listener' }
    await storage.createClientGrant({ ...agent, id: 'grant' })
    await callTool('discord_voice_join', { guildId: GUILD_ID, channelId: FAKE_VOICE_CHANNEL_ID })
    const socket = await openAsCentral(`guild_id=${GUILD_ID}&codec=opus`, userId, 'grant')
    if (typeof socket === 'number') throw new Error(`refused with ${socket}`)
    const closed = once(socket, 'close')
    /** Resolves once the host has checked the grant twice more. */
    const checked = async () => {
      const before = storageState.checks
      await vi.waitFor(() => expect(storageState.checks).toBeGreaterThan(before + 1))
    }

    await checked()
    storageState.down = true
    await storage.revokeClientGrant(userId, 'grant')
    await checked()
    expect(socket.readyState).toBe(WebSocket.OPEN)
    storageState.down = false
    const [code, reason] = (await closed) as [number, Buffer]
    expect([code, String(reason)]).toEqual([1008, 'This agent was revoked.'])
  })

  it("closes the socket of someone taken off central's allowlist, but not while the list can't be read", async () => {
    const { callTool, openAsCentral, storage, storageState } = await start()
    const userId = '234567890123456789'
    await storage.createClientGrant({ id: 'grant', userId, clientId: 'client', clientName: 'Ear' })
    await callTool('discord_voice_join', { guildId: GUILD_ID, channelId: FAKE_VOICE_CHANNEL_ID })
    const socket = await openAsCentral(`guild_id=${GUILD_ID}&codec=opus`, userId, 'grant')
    if (typeof socket === 'number') throw new Error(`refused with ${socket}`)
    const closed = once(socket, 'close')
    /** Resolves once the host has checked the socket twice more. */
    const checked = async () => {
      const before = storageState.checks
      await vi.waitFor(() => expect(storageState.checks).toBeGreaterThan(before + 1))
    }

    // Before central wrote its list, and while the list names them.
    await checked()
    await storage.setAllowedUsers([userId])
    await checked()
    storageState.down = true
    await storage.setAllowedUsers(['345678901234567891'])
    await checked()
    expect(socket.readyState).toBe(WebSocket.OPEN)
    storageState.down = false
    expect(((await closed) as [number])[0]).toBe(1008)
  })

  it('keeps the socket of someone who joined by invite open until they are removed', async () => {
    const { callTool, openAsCentral, storage, storageState } = await start()
    const userId = '234567890123456789'
    await storage.setAllowedUsers(['345678901234567891'])
    const code = await storage.makeInviteLink({ name: 'post', limit: 1, endsAt: null })
    await storage.useInvite(code ?? '', userId)
    await storage.createClientGrant({ id: 'grant', userId, clientId: 'client', clientName: 'Ear' })
    await callTool('discord_voice_join', { guildId: GUILD_ID, channelId: FAKE_VOICE_CHANNEL_ID })
    const socket = await openAsCentral(`guild_id=${GUILD_ID}&codec=opus`, userId, 'grant')
    if (typeof socket === 'number') throw new Error(`refused with ${socket}`)
    const closed = once(socket, 'close')
    const before = storageState.checks
    await vi.waitFor(() => expect(storageState.checks).toBeGreaterThan(before + 1))
    expect(socket.readyState).toBe(WebSocket.OPEN)
    await storage.removePerson(userId)
    expect(((await closed) as [number])[0]).toBe(1008)
  })

  it('opens on the stored token for the bot central names, until its person no longer manages it', async () => {
    const { callTool, openAsCentral, storage, storageState, managers } = await start()
    const userId = '234567890123456789'
    managers.add(userId)
    await storage.createClientGrant({ id: 'grant', userId, clientId: 'client', clientName: 'Ear' })
    const query = `guild_id=${GUILD_ID}&codec=opus`
    const named = { 'x-discord-mcp-bot': BOT_ID }
    // Nothing is stored for the bot yet, so there is no token to act with.
    expect(await openAsCentral(query, userId, 'grant', named)).toBe(503)

    await callTool('discord_voice_join', { guildId: GUILD_ID, channelId: FAKE_VOICE_CHANNEL_ID })
    const socket = await openAsCentral(query, userId, 'grant', named)
    if (typeof socket === 'number') throw new Error(`refused with ${socket}`)
    const closed = once(socket, 'close')
    const before = storageState.checks
    await vi.waitFor(() => expect(storageState.checks).toBeGreaterThan(before + 1))
    expect(socket.readyState).toBe(WebSocket.OPEN)
    managers.delete(userId)
    expect(((await closed) as [number])[0]).toBe(1008)
  })

  it("plays nothing more from a revoked agent that doesn't answer the close", async () => {
    const { callTool, openAsCentral, voiceServer, storage, storageState } = await start()
    const userId = '234567890123456789'
    const agent = { userId, clientId: 'client', clientName: 'Talker' }
    await storage.createClientGrant({ ...agent, id: 'grant' })
    await callTool('discord_voice_join', { guildId: GUILD_ID, channelId: FAKE_VOICE_CHANNEL_ID })
    const socket = await openAsCentral(`guild_id=${GUILD_ID}&codec=opus`, userId, 'grant')
    if (typeof socket === 'number') throw new Error(`refused with ${socket}`)
    const played = () => voiceServer.packets.filter((packet) => !packet.equals(SILENCE)).length
    socket.send(Buffer.from([0xfc, 0xff, 0xfe, 0]))
    await vi.waitFor(() => expect(played()).toBe(1))

    // Paused, it never reads the close, so the socket stays half open while it keeps sending.
    socket.pause()
    await storage.revokeClientGrant(userId, 'grant')
    const before = storageState.checks
    await vi.waitFor(() => expect(storageState.checks).toBeGreaterThan(before + 1))
    for (let index = 0; index < 5; index++) socket.send(Buffer.from([0xfc, 0xff, 0xfe, index]))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(played()).toBe(1)
  })

  it('refuses a socket without credentials, before joining, or with an unknown codec', async () => {
    const { callTool, openSocket, upgradeWithBadUrls } = await start()
    // Neither tier may crash on them, so the requests below still get answers.
    await upgradeWithBadUrls()
    expect(await openSocket(`guild_id=${GUILD_ID}&codec=opus`, {})).toBe(401)
    expect(await openSocket(`guild_id=${GUILD_ID}&codec=opus`)).toBe(409)

    await callTool('discord_voice_join', { guildId: GUILD_ID, channelId: FAKE_VOICE_CHANNEL_ID })
    expect(await openSocket(`guild_id=${GUILD_ID}&codec=mp3`)).toBe(400)
    expect(await openSocket(`guild_id=${GUILD_ID}&codec=pcm16&sample_rate=24000`)).toBeInstanceOf(
      WebSocket,
    )
  })

  it('forwards an absolute-form upgrade target to the owner as its path and query', async () => {
    const seen: string[] = []
    const host = createServer()
    host.on('upgrade', (request, socket) => {
      seen.push(request.url ?? '')
      socket.end('HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
    host.listen(0, '127.0.0.1')
    await once(host, 'listening')
    const forward = forwardVoiceToBotHosts({
      hosts: [`http://127.0.0.1:${(host.address() as AddressInfo).port}`],
      secret: SECRET,
    })
    const central = createServer()
    central.on('upgrade', (request, socket, head) => {
      socket.on('error', () => {})
      forward(request, socket, head, TOKEN, BOT_ID)
    })
    central.listen(0, '127.0.0.1')
    await once(central, 'listening')
    const agent = connect((central.address() as AddressInfo).port, '127.0.0.1')
    // Cleanup runs last first: the agent's connection goes before the servers wait out theirs.
    cleanup.push(
      () => new Promise((resolve) => host.close(resolve)),
      () => new Promise((resolve) => central.close(resolve)),
      () => agent.destroy(),
    )
    agent.on('error', () => {})
    await once(agent, 'connect')
    agent.write(
      `GET http://relay.test/voice?guild_id=${GUILD_ID}&codec=opus HTTP/1.1\r\nHost: relay.test\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    const [answer] = await once(agent, 'data')
    expect(String(answer)).toMatch(/^HTTP\/1\.1 409/)
    expect(seen).toEqual([`/voice?guild_id=${GUILD_ID}&codec=opus`])
  })

  it('takes the host side down when an agent leaves while the host is still admitting it', async () => {
    // A bot host that holds the handshake until told to finish it.
    const sockets = new WebSocketServer({ noServer: true })
    let finish = () => {}
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })
    let hostSide: Promise<unknown> | undefined
    const host = createServer()
    // Both stubs listen for socket errors, as the server binary's handlers do.
    host.on('upgrade', (request, socket, head) => {
      socket.on('error', () => {})
      // Reading, so the socket hears central hang up; nothing arrives after the upgrade request.
      // A server's sockets are half-open, so hanging up ends the stream without closing it.
      socket.resume()
      hostSide = once(socket, 'end')
      void finished.then(() => sockets.handleUpgrade(request, socket, head, () => {}))
    })
    host.listen(0, '127.0.0.1')
    await once(host, 'listening')
    const forward = forwardVoiceToBotHosts({
      hosts: [`http://127.0.0.1:${(host.address() as AddressInfo).port}`],
      secret: SECRET,
    })
    const central = createServer()
    central.on('upgrade', (request, socket, head) => {
      socket.on('error', () => {})
      forward(request, socket, head, TOKEN, BOT_ID)
    })
    central.listen(0, '127.0.0.1')
    await once(central, 'listening')
    cleanup.push(
      () => new Promise((resolve) => central.close(resolve)),
      () => {
        for (const client of sockets.clients) client.terminate()
        host.closeAllConnections()
        return new Promise((resolve) => host.close(resolve))
      },
    )

    // The agent's connection resets, so central sees it close without an end.
    const agent = connect((central.address() as AddressInfo).port, '127.0.0.1')
    // Before any wait, so a failed one still lets `central.close()` finish.
    cleanup.push(() => agent.destroy())
    agent.on('error', () => {})
    await once(agent, 'connect')
    agent.write(
      `GET /voice?guild_id=${GUILD_ID}&codec=opus HTTP/1.1\r\nHost: localhost\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    await vi.waitFor(() => expect(hostSide).toBeDefined())
    agent.resetAndDestroy()
    // Central cuts the host's socket while the host is still admitting, not once it upgrades.
    await hostSide
    finish()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(sockets.clients.size).toBe(0)
  })
})
