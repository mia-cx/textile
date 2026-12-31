import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import opus from '@discordjs/opus'
import type { Storage, StorageWatcher } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createBotRuntimes } from '../src/runtimes.ts'
import {
  DAVE_MAGIC_MARKER,
  FAKE_VOICE_CHANNEL_ID,
  FAKE_VOICE_MEMBER_ID,
  fakeGateway,
  fakeVoiceServer,
  manualClock,
} from '../src/testing.ts'
import { createTokenVault } from '../src/vault.ts'
import {
  JOIN_TIMEOUT_MS,
  NOTICE_CHECK_MS,
  parseAudioFormat,
  type VoiceEvent,
} from '../src/voice.ts'

const BOT_ID = '345678901234567890'
const GUILD_ID = '234567890123456789'
const TOKEN = 'private-bot-token'
const HOUR = 60 * 60 * 1000
const SILENCE = Buffer.from([0xf8, 0xff, 0xfe])
const ALICE = FAKE_VOICE_MEMBER_ID
const BOB = '222222222222222222'
const CAROL = '333333333333333333'
/** The click behind an opt-out that a test stores itself. */
const CLICK = '800000000000000001'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/**
 * Wait until `count` of the bot's shards have saved the session READY started. A host resumes a
 * shard it takes over from that save, so a handover before it identifies afresh.
 */
const sessionsSaved = (storage: Storage, count: number) =>
  vi.waitFor(async () =>
    expect(
      (await createTokenVault(Buffer.alloc(32, 1), storage).loadOnline())[0]?.sessions.size,
    ).toBe(count),
  )

/** A bot online on a fake Gateway that routes voice joins to a fake voice server. */
const start = async ({
  heartbeatIntervalMs = 41_250,
  answersVoice = true,
  shards = 1,
  members = [ALICE],
  sendMessages = true,
  interactionsEndpoint = null as string | null,
  onDispatch = (_botId: string, _event: string, _data: unknown) => {},
  /** Stands between the bot and the fake Discord, as for slowing a request. */
  through = (discordFetch: typeof fetch): typeof fetch => discordFetch,
  // Leases are proven in the runtimes suite; keep their lapses out of these clock jumps.
  leaseTtlMs = 100 * HOUR,
} = {}) => {
  const storage = await inMemoryStorage()
  const voiceServer = await fakeVoiceServer({ members })
  const gateway = await fakeGateway(
    heartbeatIntervalMs,
    answersVoice ? { botId: BOT_ID, endpoint: voiceServer.endpoint } : undefined,
  )
  const clock = manualClock()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  // The opt-out feed from storage, which a test can cut and restore, and opt-out lookups, which
  // it can hold.
  let feed: StorageWatcher | undefined
  let cut = false
  let held: Promise<void> | undefined
  let release = () => {}
  let renewing = true
  let refusedRenewal = () => {}
  let taken: string | undefined
  let saving: Promise<void> | undefined
  let pinsRead: Promise<void> | undefined
  let failSave = false
  /** Leases this host claimed, each with the time it claimed it at. */
  const claims: Array<{ readonly name: string; readonly at: number }> = []
  const bots = createBotRuntimes({
    vault: {
      ...vault,
      storeSession: async (...args) => {
        await saving
        if (failSave && args[2].stale === true) {
          failSave = false
          throw new Error('Connection terminated unexpectedly')
        }
        return vault.storeSession(...args)
      },
    },
    storage: {
      ...storage,
      liveLeases: async (prefix, now) => {
        const live = await storage.liveLeases(prefix, now)
        if (prefix === 'pin:' && live.length > 0 && pinsRead !== undefined) await pinsRead
        return live
      },
      claimLease: async (...args) => {
        const [name, holder, at] = args
        const lease = await storage.claimLease(...args)
        if (lease.holder === holder) claims.push({ name, at })
        return lease
      },
      checkIn: async (...args) => {
        if (!renewing) {
          refusedRenewal()
          throw new Error('Connection refused')
        }
        const found = await storage.checkIn(...args)
        const lost = taken
        taken = undefined
        if (lost === undefined) return found
        return { ...found, renewed: found.renewed.filter((name) => !name.startsWith(lost)) }
      },
      renewLeases: (...args) =>
        renewing ? storage.renewLeases(...args) : Promise.reject(new Error('Connection refused')),
      voiceOptedOut: async (...lookup) => {
        await held
        return storage.voiceOptedOut(...lookup)
      },
      watch: (watcher) => {
        feed = watcher
        return storage.watch({
          ...watcher,
          optOutChanged: (change) => {
            if (!cut) watcher.optOutChanged(change)
          },
        })
      },
    },
    clock,
    log: () => {},
    self: 'bot-host-0',
    discordFetch: through(gateway.discordFetch({ shards, sendMessages, interactionsEndpoint })),
    onDispatch,
    leaseTtlMs,
  })
  cleanup.push(storage.close, voiceServer.close, gateway.close, bots.close)
  await bots.use(BOT_ID, TOKEN)
  const voice = bots.voice(BOT_ID)
  if (voice === undefined) throw new Error('the bot is not running')
  const outage = {
    start: () => {
      cut = true
      feed?.lost(new Error('connection terminated'))
    },
    end: () => {
      cut = false
      feed?.live()
    },
  }
  const lookups = {
    hold: () => {
      held = new Promise((resolve) => {
        release = resolve
      })
    },
    release: () => {
      held = undefined
      release()
    },
  }
  const leases = {
    /** A pass waits after claiming voice pins until the returned function is called. */
    holdPins: () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      pinsRead = promise
      return resolve
    },
    /** Storage stops answering lease renewals. Resolves when the first renewal is refused. */
    cut: () => {
      renewing = false
      const { promise, resolve } = Promise.withResolvers<void>()
      refusedRenewal = resolve
      return promise
    },
    restore: () => {
      renewing = true
    },
    /** Resolves once this host has claimed `name` at the current time, as in taking it back. */
    claimed: (name: string) =>
      vi.waitFor(() => expect(claims).toContainEqual({ name, at: clock.date() })),
    /** The next renewal keeps every lease but those named `prefix…`, which another host took. */
    lose: (prefix: string) => {
      taken = prefix
    },
    /** The next write of a session ended for a fresh Identify fails. */
    failSession: () => {
      failSave = true
    },
    /** Session writes wait until the returned function is called. */
    holdSessions: () => {
      let release = () => {}
      saving = new Promise((resolve) => {
        release = resolve
      })
      return () => {
        saving = undefined
        release()
      }
    },
  }
  return { bots, storage, vault, voice, voiceServer, gateway, clock, outage, lookups, leases }
}

/** An agent's WebSocket and the server side of it, which the bot host takes over. */
const agentSocket = async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const accepted = once(server, 'connection')
  const agent = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`)
  const [socket] = (await accepted) as [WebSocket]
  await once(agent, 'open')
  cleanup.push(
    () =>
      new Promise((resolve) => {
        for (const client of server.clients) client.terminate()
        server.close(resolve)
      }),
  )
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    agent.on('close', (code, reason) => resolve({ code, reason: String(reason) })),
  )
  return { agent, socket, closed }
}

const daveReady = (voiceServer: Awaited<ReturnType<typeof fakeVoiceServer>>) =>
  vi.waitFor(() => expect(voiceServer.received).toContainEqual({ op: 23, d: { transition_id: 1 } }))

/** Audio plays in real time, so this waits out the clip. */
const stoppedSpeaking = (voiceServer: Awaited<ReturnType<typeof fakeVoiceServer>>) =>
  vi.waitFor(() =>
    expect(voiceServer.received).toContainEqual(
      expect.objectContaining({ op: 5, d: expect.objectContaining({ speaking: 0 }) }),
    ),
  )

describe('voice', () => {
  it("plays an agent's Opus packets end-to-end encrypted, then stops speaking", async () => {
    const { voice, voiceServer, gateway } = await start()
    // Called before the bot is online: the join waits for it.
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    expect(gateway.connections[0]?.received).toContainEqual({
      op: 4,
      d: {
        guild_id: GUILD_ID,
        channel_id: FAKE_VOICE_CHANNEL_ID,
        self_deaf: true,
        self_mute: false,
      },
    })
    expect(voiceServer.received[0]).toMatchObject({ op: 0, d: { max_dave_protocol_version: 1 } })
    await daveReady(voiceServer)

    const { agent, socket } = await agentSocket()
    expect(voice.attach(GUILD_ID, socket, { codec: 'opus' })).toBe(true)
    // 2.4 seconds sent at once, faster than real time, in more bytes than one socket read: the
    // bot host stops reading once a second is queued, and reads on as it plays.
    const opus = Array.from({ length: 120 }, (_, index) => {
      const packet = Buffer.alloc(1000, index)
      packet[0] = 0xfc
      return packet
    })
    for (const packet of opus) agent.send(packet)

    await stoppedSpeaking(voiceServer)
    const audio = voiceServer.packets.filter((packet) => !packet.equals(SILENCE))
    expect(audio).toHaveLength(120)
    for (const [index, packet] of audio.entries()) {
      expect(packet.subarray(-2)).toEqual(DAVE_MAGIC_MARKER)
      expect(packet.includes(opus[index] as Buffer)).toBe(false)
    }
  })

  it('encodes pcm16 at the agent sample rate into 20 ms packets', async () => {
    const { voice, voiceServer } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    voice.attach(GUILD_ID, socket, { codec: 'pcm16', sampleRate: 24_000, channels: 1 })

    // 100 ms of a 440 Hz tone at 24 kHz mono, split across messages mid-frame.
    const pcm = Buffer.alloc(2400 * 2)
    for (let sample = 0; sample < 2400; sample++) {
      pcm.writeInt16LE(
        Math.round(8000 * Math.sin((2 * Math.PI * 440 * sample) / 24_000)),
        sample * 2,
      )
    }
    agent.send(pcm.subarray(0, 3000))
    agent.send(pcm.subarray(3000))

    await stoppedSpeaking(voiceServer)
    const audio = voiceServer.packets.filter((packet) => !packet.equals(SILENCE))
    expect(audio).toHaveLength(5)
    for (const packet of audio) expect(packet.subarray(-2)).toEqual(DAVE_MAGIC_MARKER)
  })

  it('closes the socket when a newer one replaces it, the bot leaves, or Discord disconnects it', async () => {
    const { voice, voiceServer, gateway, clock } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    const replaced = await agentSocket()
    voice.attach(GUILD_ID, replaced.socket, { codec: 'opus' })
    const left = await agentSocket()
    voice.attach(GUILD_ID, left.socket, { codec: 'opus' })
    expect(await replaced.closed).toEqual({
      code: 4000,
      reason: 'Another voice socket replaced this one.',
    })

    // Two seconds ahead of playback, so the bot host has stopped reading the socket.
    for (let index = 0; index < 100; index++) left.agent.send(Buffer.alloc(1000, 0xfc))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(voice.leave(GUILD_ID)).toBe(true)
    expect(await left.closed).toEqual({ code: 1000, reason: 'The bot left the voice channel.' })
    expect(gateway.connections[0]?.received.at(-1)).toMatchObject({
      op: 4,
      d: { guild_id: GUILD_ID, channel_id: null },
    })
    expect(voice.joined(GUILD_ID)).toBe(false)

    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    const kicked = await agentSocket()
    voice.attach(GUILD_ID, kicked.socket, { codec: 'opus' })
    // Discord's close for a bot disconnected from the channel. It gets five seconds to return.
    voiceServer.disconnect(4014)
    let outcome: { code: number; reason: string } | undefined
    void kicked.closed.then((closed) => {
      outcome = closed
    })
    await vi.waitFor(() => {
      clock.advance(5_000)
      expect(outcome).toEqual({ code: 1000, reason: 'The bot left the voice channel.' })
    })
  })

  it('closes the socket when the bot goes offline', async () => {
    const { bots, voice } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    const { socket, closed } = await agentSocket()
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    bots.close()
    expect(await closed).toEqual({ code: 1001, reason: 'The bot went offline.' })
  })

  it('closes the socket when the host can no longer rely on serving the bot', async () => {
    const { voice, clock, leases } = await start({ leaseTtlMs: 15_000 })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    const { socket, closed } = await agentSocket()
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    let outcome: { code: number; reason: string } | undefined
    void closed.then((result) => {
      outcome = result
    })

    // Another host may take the bot's REST lease, and with it the bot's voice, once it expires.
    leases.cut()
    await vi.waitFor(() => {
      clock.advance(5_000)
      expect(outcome).toEqual({ code: 1001, reason: 'The bot went offline.' })
    })
  })

  it('ends the session of a shard that could not say the bot left, once the host loses the bot', async () => {
    const leaseTtlMs = 15_000
    const { voice, vault, gateway, clock, leases, storage } = await start({ leaseTtlMs })
    const releasePins = leases.holdPins()
    cleanup.push(releasePins)
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await vi.waitFor(async () =>
      expect(await storage.liveLeases('pin:', clock.date())).toHaveLength(1),
    )
    const renewalRefused = leases.cut()
    // The leases lapse 10 s in, while Discord has the shard reconnecting.
    clock.advance(9_500)
    gateway.connections[0]?.send({ op: 9, d: true })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000), 10_000)
    clock.advance(500)

    // The in-flight pass finishes after losing the host lease. It must leave the shard's hold
    // alone so the stale session write can land under it.
    releasePins()
    await renewalRefused
    expect(await storage.liveLeases('shard:', leaseTtlMs)).toEqual([])

    // A resumed session would still have the bot in the channel, with nothing relaying.
    await vi.waitFor(async () => {
      expect((await vault.loadOnline())[0]?.sessions.get(0)).toMatchObject({ stale: true })
    }, 10_000)
  })

  it('restarts such a shard only once its ended session is saved', async () => {
    const { voice, gateway, clock, leases } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    // Discord has the shard reconnecting when the next pass hears another host took the bot.
    clock.advance(4_500)
    gateway.connections[0]?.send({ op: 9, d: true })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))
    const saved = leases.holdSessions()
    leases.lose(`bot:${BOT_ID}`)
    clock.advance(500)
    await vi.waitFor(() => expect(voice.joined(GUILD_ID)).toBe(false))
    saved()

    // It waits out the turn of the Identify that started the session it replaces.
    await vi.waitFor(() => {
      clock.advance(1_000)
      expect(gateway.connections[1]?.received[0]).toBeDefined()
    })
    expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 2 })
  })

  it('restarts such a shard afresh when it takes the shard back before the end is saved', async () => {
    const { voice, gateway, clock, leases } = await start({ leaseTtlMs: 15_000 })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    // Storage holds a session write, then stops renewing leases.
    const saved = leases.holdSessions()
    gateway.connections[0]?.send({ op: 0, t: 'MESSAGE_CREATE', s: 20, d: {} })
    leases.cut()
    // The leases lapse 10 s in, while Discord has the shard reconnecting.
    clock.advance(9_500)
    gateway.connections[0]?.send({ op: 9, d: true })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))
    clock.advance(500)

    // Storage recovers, the host takes its shard back, and then the held writes land, but for
    // the session's end, which fails once.
    leases.restore()
    clock.advance(5_000)
    await leases.claimed(`shard:${BOT_ID}:0`)
    leases.failSession()
    saved()

    await vi.waitFor(() => {
      clock.advance(1_000)
      expect(gateway.connections[1]?.received[0]).toBeDefined()
    })
    expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 2 })
  })

  it('restarts such a shard afresh even when saving its ended session failed once', async () => {
    const { voice, gateway, clock, leases } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    clock.advance(4_500)
    gateway.connections[0]?.send({ op: 9, d: true })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))
    // Storage drops the write that ends the session; the shard's lease outlives it.
    leases.failSession()
    leases.lose(`bot:${BOT_ID}`)
    clock.advance(500)
    // The pass hears another host took the bot, closing its voice here, before the shard's own
    // reconnect comes due.
    await vi.waitFor(() => expect(voice.joined(GUILD_ID)).toBe(false))

    await vi.waitFor(() => {
      clock.advance(1_000)
      expect(gateway.connections[1]?.received[0]).toBeDefined()
    })
    expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 2 })
  })

  it('ends the session of a shard it loses while the bot is in that shard’s channel', async () => {
    const { voice, gateway, clock, leases } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)

    // Another host takes the shard, but this host still serves the bot.
    leases.lose(`shard:${BOT_ID}:`)
    clock.advance(5_000)

    // Resumed, the session would keep the bot in a channel this host's voice no longer carries.
    await vi.waitFor(() => {
      clock.advance(1_000)
      expect(gateway.connections[1]?.received[0]).toBeDefined()
    })
    expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 2 })
  })

  it('closes the socket on a text message or audio that does not fit the codec', async () => {
    const { voice } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)

    const text = await agentSocket()
    voice.attach(GUILD_ID, text.socket, { codec: 'opus' })
    text.agent.send('hello')
    expect(await text.closed).toMatchObject({ code: 1003 })

    const split = await agentSocket()
    voice.attach(GUILD_ID, split.socket, { codec: 'pcm16', sampleRate: 48_000, channels: 2 })
    split.agent.send(Buffer.alloc(6))
    expect(await split.closed).toMatchObject({ code: 1007 })
  })

  it('keeps a bot with an open voice socket online past the idle timeout', async () => {
    // Heartbeats are proven in the shard suite; keep them out of this 48-hour window.
    const { storage, voice, gateway, clock } = await start({ heartbeatIntervalMs: 100 * HOUR })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    const { agent, socket } = await agentSocket()
    voice.attach(GUILD_ID, socket, { codec: 'opus' })

    // The pass that starts the timer over read the bot when its time had run out.
    clock.advance(24 * HOUR)
    await vi.waitFor(async () =>
      expect((await storage.loadBot(BOT_ID))?.online?.until).toBe(48 * HOUR),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(voice.joined(GUILD_ID)).toBe(true)

    agent.close()
    await once(socket, 'close')
    clock.advance(24 * HOUR)
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(1000))
  })

  it('waits out a Gateway reconnect to join, and leaves once the session resumes', async () => {
    const { voice, gateway, clock } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    // Discord asks the bot to reconnect, which it routinely does.
    gateway.connections[0]?.send({ op: 7 })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))

    const joining = voice.join('234567890123456780', FAKE_VOICE_CHANNEL_ID)
    // A leave while disconnected can't reach Discord yet, and the resumed session still has the
    // bot in the channel.
    expect(voice.leave(GUILD_ID)).toBe(true)
    clock.advance(1_000)
    await vi.waitFor(() => expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 6 }))
    gateway.connections[1]?.send({ op: 0, t: 'RESUMED', s: 2 })
    await joining
    expect(voice.joined('234567890123456780')).toBe(true)
    expect(gateway.connections[1]?.received).toContainEqual({
      op: 4,
      d: { guild_id: GUILD_ID, channel_id: null, self_deaf: true, self_mute: false },
    })
  })

  it('ends a join still waiting out a Gateway reconnect when the bot leaves that server', async () => {
    const { voice, gateway, clock } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    gateway.connections[0]?.send({ op: 7 })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))

    const other = '234567890123456780'
    const joining = voice.join(other, FAKE_VOICE_CHANNEL_ID)
    expect(voice.leave(other)).toBe(true)
    await expect(joining).rejects.toThrow('The bot left the voice channel.')
    clock.advance(1_000)
    await vi.waitFor(() => expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 6 }))
    gateway.connections[1]?.send({ op: 0, t: 'RESUMED', s: 2 })
    await vi.waitFor(() => expect(voice.joined(GUILD_ID)).toBe(true))
    expect(voice.joined(other)).toBe(false)
  })

  it('brings a bot back with a fresh session when its leave could not reach Discord', async () => {
    const { bots, storage, vault, voice, gateway, clock } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await vi.waitFor(async () => expect((await vault.loadOnline())[0]?.sessions.size).toBe(1))
    gateway.connections[0]?.send({ op: 7 })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))

    // Shutting down mid-reconnect: a resumed session would still have the bot in the channel.
    await bots.close()
    const next = createBotRuntimes({
      vault,
      storage,
      clock,
      log: () => {},
      self: 'bot-host-0',
      discordFetch: gateway.discordFetch(),
      leaseTtlMs: 100 * HOUR,
    })
    cleanup.push(next.close)
    // It waits out the turn of the Identify that started the session it replaces.
    clock.advance(6_000)
    await vi.waitFor(() =>
      expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 2, d: { token: TOKEN } }),
    )
  })

  it("joins through the shard that carries the server's events", async () => {
    const { voice, voiceServer, gateway, clock } = await start({ shards: 2 })
    // (guild_id >> 22) % 2 is 1, so shard 1 of 2 carries this server.
    const guildId = '419430399995805696'
    const joining = voice.join(guildId, FAKE_VOICE_CHANNEL_ID)
    // Shard 1 identifies a turn, six seconds, after shard 0.
    await vi.waitFor(() => expect(gateway.connections).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 50))
    clock.advance(6_000)
    await joining
    await daveReady(voiceServer)

    const onShard = (shardId: number) =>
      gateway.connections.find(
        ({ received }) =>
          (received[0]?.d as { shard?: number[] } | undefined)?.shard?.[0] === shardId,
      )?.received ?? []
    const joinPayload = { op: 4, d: expect.objectContaining({ guild_id: guildId }) }
    expect(onShard(1)).toContainEqual(joinPayload)
    expect(onShard(0)).not.toContainEqual(joinPayload)
  })

  it('fails the join when Discord does not connect the bot', async () => {
    const { voice, gateway, clock } = await start({ answersVoice: false })
    const joining = voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await vi.waitFor(() =>
      expect(gateway.connections[0]?.received).toContainEqual(expect.objectContaining({ op: 4 })),
    )
    clock.advance(JOIN_TIMEOUT_MS)
    await expect(joining).rejects.toThrow('Discord did not connect the bot to the voice channel.')
    expect(voice.joined(GUILD_ID)).toBe(false)
  })

  it("moves the server's shard to the host whose voice joins there", async () => {
    const storage = await inMemoryStorage()
    const voiceServer = await fakeVoiceServer()
    const gateway = await fakeGateway(100 * HOUR, { botId: BOT_ID, endpoint: voiceServer.endpoint })
    const clock = manualClock()
    // Of two shards, host b runs shard 0, which carries this server's events.
    const hosts = ['host-a', 'host-b'].map((self) =>
      createBotRuntimes({
        vault: createTokenVault(Buffer.alloc(32, 1), storage),
        storage,
        clock,
        log: () => {},
        self,
        discordFetch: gateway.discordFetch({ shards: 2, maxConcurrency: 2 }),
        leaseTtlMs: 100 * HOUR,
      }),
    )
    const [owner, other] = hosts
    cleanup.push(storage.close, voiceServer.close, gateway.close, ...hosts.map((h) => h.close))
    await vi.waitFor(async () =>
      expect(await storage.liveLeases('host:', clock.date())).toHaveLength(2),
    )
    await owner?.use(BOT_ID, TOKEN)
    await other?.use(BOT_ID, TOKEN)
    await vi.waitFor(() =>
      expect(gateway.connections.filter((c) => c.received[0]?.op === 2)).toHaveLength(2),
    )
    await sessionsSaved(storage, 2)
    const before = gateway.connections.find(
      (c) => (c.received[0]?.d as { shard?: number[] } | undefined)?.shard?.[0] === 0,
    )

    const joining = owner?.voice(BOT_ID)?.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    // Host a pins the shard, even behind passes storage's feed started.
    await vi.waitFor(async () =>
      expect(await storage.liveLeases('pin:', clock.date())).toHaveLength(1),
    )
    // Host b hands shard 0 over on its next pass, and host a resumes it.
    clock.advance(5_000)
    await vi.waitFor(() => expect(before?.closeCode).toBe(4000))
    clock.advance(5_000)
    await vi.waitFor(() => expect(gateway.connections[2]?.received[0]).toMatchObject({ op: 6 }))
    gateway.connections[2]?.send({ op: 0, t: 'RESUMED', s: 2 })
    await joining
    expect(gateway.connections[2]?.received).toContainEqual({
      op: 4,
      d: {
        guild_id: GUILD_ID,
        channel_id: FAKE_VOICE_CHANNEL_ID,
        self_deaf: true,
        self_mute: false,
      },
    })
  })

  it('joins through a shard whose session started before the bot’s voice was first used', async () => {
    const storage = await inMemoryStorage()
    const voiceServer = await fakeVoiceServer()
    const gateway = await fakeGateway(100 * HOUR, { botId: BOT_ID, endpoint: voiceServer.endpoint })
    const log = vi.fn()
    const bots = createBotRuntimes({
      vault: createTokenVault(Buffer.alloc(32, 1), storage),
      storage,
      clock: manualClock(),
      log,
      self: 'bot-host-0',
      discordFetch: gateway.discordFetch(),
      leaseTtlMs: 100 * HOUR,
    })
    cleanup.push(storage.close, voiceServer.close, gateway.close, bots.close)
    await bots.use(BOT_ID, TOKEN)
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('is online')))

    await bots.voice(BOT_ID)?.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    expect(gateway.connections[0]?.received).toContainEqual(
      expect.objectContaining({ op: 4, d: expect.objectContaining({ guild_id: GUILD_ID }) }),
    )
  })

  it('moves a remote shard for a join asked before this host knew the bot was online', async () => {
    const storage = await inMemoryStorage()
    const voiceServer = await fakeVoiceServer()
    const gateway = await fakeGateway(100 * HOUR, { botId: BOT_ID, endpoint: voiceServer.endpoint })
    const clock = manualClock()
    // The bot's one shard lands on host b.
    const hosts = ['host-a', 'host-b'].map((self) =>
      createBotRuntimes({
        vault: createTokenVault(Buffer.alloc(32, 1), storage),
        storage,
        clock,
        log: () => {},
        self,
        discordFetch: gateway.discordFetch(),
        leaseTtlMs: 100 * HOUR,
      }),
    )
    const [owner, other] = hosts
    cleanup.push(storage.close, voiceServer.close, gateway.close, ...hosts.map((h) => h.close))
    await vi.waitFor(async () =>
      expect(await storage.liveLeases('host:', clock.date())).toHaveLength(2),
    )
    await other?.use(BOT_ID, TOKEN)
    await vi.waitFor(() => expect(gateway.connections[0]?.received[0]?.op).toBe(2))
    await sessionsSaved(storage, 1)

    // As the relay does: the agent call records the bot without waiting, then joins.
    const used = owner?.use(BOT_ID, TOKEN)
    const joining = owner?.voice(BOT_ID)?.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await used
    // Host b hands the shard over on its next pass only if host a has asked for it by then.
    await vi.waitFor(async () =>
      expect(await storage.liveLeases('pin:', clock.date())).toHaveLength(1),
    )
    clock.advance(5_000)
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))
    clock.advance(5_000)
    await vi.waitFor(() => expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 6 }))
    gateway.connections[1]?.send({ op: 0, t: 'RESUMED', s: 2 })
    await joining
    expect(gateway.connections[1]?.received).toContainEqual(
      expect.objectContaining({ op: 4, d: expect.objectContaining({ guild_id: GUILD_ID }) }),
    )
  })

  it("keeps a receiving session's server shard on its host for as long as it lasts", async () => {
    const storage = await inMemoryStorage()
    const voiceServer = await fakeVoiceServer()
    const gateway = await fakeGateway(100 * HOUR, { botId: BOT_ID, endpoint: voiceServer.endpoint })
    const clock = manualClock()
    // Of two shards, host b runs shard 0, which carries this server's events. Host a's list makes
    // it the bot's REST owner, which checks how Discord delivers the notice's clicks.
    const hosts = ['host-a', 'host-b'].map((self) =>
      createBotRuntimes({
        vault: createTokenVault(Buffer.alloc(32, 1), storage),
        storage,
        clock,
        log: () => {},
        self,
        discordFetch: gateway.discordFetch({ shards: 2, maxConcurrency: 2 }),
        leaseTtlMs: 100 * HOUR,
        owns: () => self === 'host-a',
      }),
    )
    const [owner, other] = hosts
    cleanup.push(storage.close, voiceServer.close, gateway.close, ...hosts.map((h) => h.close))
    await vi.waitFor(async () =>
      expect(await storage.liveLeases('host:', clock.date())).toHaveLength(2),
    )
    await owner?.use(BOT_ID, TOKEN)
    await other?.use(BOT_ID, TOKEN)
    await vi.waitFor(() =>
      expect(gateway.connections.filter((c) => c.received[0]?.op === 2)).toHaveLength(2),
    )
    await sessionsSaved(storage, 2)

    const joining = owner?.voice(BOT_ID)?.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await vi.waitFor(async () =>
      expect(await storage.liveLeases('pin:', clock.date())).toHaveLength(1),
    )
    clock.advance(5_000)
    clock.advance(5_000)
    await vi.waitFor(() => expect(gateway.connections[2]?.received[0]).toMatchObject({ op: 6 }))
    gateway.connections[2]?.send({ op: 0, t: 'RESUMED', s: 2 })
    expect(await joining).toEqual({ receiving: true })

    // Long past the time a join alone keeps the shard, it stays while the bot is in the channel.
    for (let pass = 0; pass < 10; pass += 1) {
      clock.advance(5_000)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(gateway.connections[2]?.closeCode).toBeUndefined()
    expect(gateway.connections).toHaveLength(3)
    expect(owner?.voice(BOT_ID)?.joined(GUILD_ID)).toBe(true)
  })
})

/** What an agent hears on its voice socket: events, and each speaker's packets by user ID. */
const listen = (agent: WebSocket) => {
  const events: VoiceEvent[] = []
  const audio: Array<{ readonly userId: string; readonly payload: Buffer }> = []
  agent.on('message', (data: Buffer, isBinary) => {
    if (!isBinary) return void events.push(JSON.parse(String(data)))
    audio.push({ userId: data.readBigUInt64BE(0).toString(), payload: data.subarray(8) })
  })
  const from = (userId: string) =>
    audio.filter((heard) => heard.userId === userId).map(({ payload }) => payload)
  return { events, audio, from }
}

/**
 * The agent heard exactly these people join, in any order: each join waits on that person's own
 * opt-out lookup, and storage answers them in any order.
 */
const joinedAll = (events: ReadonlyArray<VoiceEvent>, ...userIds: string[]) => {
  expect(events).toHaveLength(userIds.length)
  expect(events).toEqual(
    expect.arrayContaining(userIds.map((user_id) => ({ type: 'join', user_id }))),
  )
}

/** Distinct Opus-shaped packets, none of them the plaintext silence frame. */
const speech = (count: number, tag: number) =>
  Array.from({ length: count }, (_, index) => Buffer.from([0xfc, tag, index, 1, 2, 3]))

/** Long enough for audio the bot would relay to have arrived. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

let clicks = 0
/** Someone clicks one of Textile's buttons in the server. */
const click = (gateway: Awaited<ReturnType<typeof fakeGateway>>, userId: string, button: string) =>
  gateway.connections[0]?.send({
    op: 0,
    t: 'INTERACTION_CREATE',
    s: 1000 + ++clicks,
    d: {
      id: String(900000000000000000n + BigInt(clicks)),
      application_id: BOT_ID,
      token: `interaction-token-${clicks}`,
      type: 3,
      guild_id: GUILD_ID,
      member: { user: { id: userId } },
      data: { custom_id: `textile:voice:${button}`, component_type: 2 },
    },
  })

/** Textile's replies to clicks so far, oldest first. */
const replies = (gateway: Awaited<ReturnType<typeof fakeGateway>>) =>
  gateway.rest
    .filter(({ method }) => method === 'PATCH')
    .map(
      ({ body }) =>
        body as { content: string; components: Array<{ components: [{ custom_id: string }] }> },
    )
/** Resolves with the undo button on the `count`th reply, as `click` takes it, once it is there. */
const undoOn = async (gateway: Awaited<ReturnType<typeof fakeGateway>>, count: number) => {
  await vi.waitFor(() => expect(replies(gateway)).toHaveLength(count))
  const id = replies(gateway)[count - 1]?.components[0]?.components[0].custom_id ?? ''
  expect(id).toMatch(/^textile:voice:undo:/)
  return id.slice('textile:voice:'.length)
}

const NOTICE = `/channels/${FAKE_VOICE_CHANNEL_ID}/messages`
const ELSEWHERE = '345678901234567891'

/** A moderator drags the bot into another voice channel. */
const moveBot = (gateway: Awaited<ReturnType<typeof fakeGateway>>, channelId: string) =>
  gateway.connections[0]?.send({
    op: 0,
    t: 'VOICE_STATE_UPDATE',
    s: 999,
    d: { guild_id: GUILD_ID, channel_id: channelId, user_id: BOT_ID, session_id: 'moved' },
  })
const voiceStates = (gateway: Awaited<ReturnType<typeof fakeGateway>>) =>
  (gateway.connections[0]?.received ?? []).filter(({ op }) => op === 4)

describe('receiving voice', () => {
  it('relays each speaker separately, tagged with their user ID, only once the notice is up', async () => {
    const { voice, voiceServer, gateway } = await start({ members: [ALICE, BOB] })
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)).toEqual({ receiving: false })
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })

    // A session that only sends hears nobody, and Discord shows the bot deafened.
    await voiceServer.speak(ALICE, speech(2, 0xa0))
    await settle()
    expect(heard.events).toEqual([])
    expect(heard.audio).toEqual([])
    expect(gateway.rest).toEqual([])
    expect(voiceStates(gateway).at(-1)).toMatchObject({ d: { self_deaf: true } })

    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({ receiving: true })
    expect(gateway.rest).toEqual([
      {
        method: 'POST',
        path: NOTICE,
        body: expect.objectContaining({
          allowed_mentions: { parse: [] },
          components: [
            expect.objectContaining({
              components: [
                expect.objectContaining({
                  label: 'Opt out here',
                  custom_id: 'textile:voice:opt-out:bot',
                }),
                expect.objectContaining({
                  label: 'Opt out of all Textile bots',
                  custom_id: 'textile:voice:opt-out:all',
                }),
              ],
            }),
          ],
        }),
      },
    ])
    await vi.waitFor(() =>
      expect(voiceStates(gateway).at(-1)).toMatchObject({ d: { self_deaf: false } }),
    )
    await vi.waitFor(() => joinedAll(heard.events, ALICE, BOB))

    // Bob's SSRC isn't named yet, so his first packets can't be told apart and are dropped.
    await voiceServer.speak(BOB, speech(2, 0xbe), { announce: false })
    const fromAlice = speech(3, 0xa1)
    const fromBob = speech(2, 0xb1)
    await voiceServer.speak(ALICE, fromAlice)
    await voiceServer.speak(BOB, fromBob)
    await vi.waitFor(() => {
      expect(heard.from(ALICE)).toEqual(fromAlice)
      expect(heard.from(BOB)).toEqual(fromBob)
    })
    await vi.waitFor(() =>
      expect(heard.events).toContainEqual({ type: 'speaking', user_id: BOB, speaking: false }),
    )
    expect(heard.events).toContainEqual({ type: 'speaking', user_id: ALICE, speaking: true })
    expect(heard.events).toContainEqual({ type: 'speaking', user_id: ALICE, speaking: false })
  })

  it('sends opus-rtp with the RTP header and arrival time of each packet, lost and swapped ones too', async () => {
    const { voice, voiceServer, storage, clock } = await start({ members: [ALICE, BOB, CAROL] })
    await storage.setVoiceOptOut({ everywhere: true }, CAROL, true, CLICK)
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus-rtp' })
    await vi.waitFor(() => joinedAll(heard.events, ALICE, BOB))

    // Of Alice's four packets, the second is lost and the last two arrive swapped.
    clock.advance(1_000)
    const [first, lost, third, fourth] = speech(4, 0xa0) as [Buffer, Buffer, Buffer, Buffer]
    await voiceServer.speak(ALICE, [first, lost, third, fourth], {
      network: ([a, , c, d]) => [a, d, c].filter((packet) => packet !== undefined),
    })
    await vi.waitFor(() => expect(heard.from(ALICE)).toHaveLength(3))
    clock.advance(70_000)
    const [fromBob] = speech(1, 0xb0) as [Buffer]
    await voiceServer.speak(BOB, [fromBob])
    await voiceServer.speak(CAROL, speech(2, 0xc0))
    await vi.waitFor(() => expect(heard.from(BOB)).toHaveLength(1))
    await settle()

    // RTP version 2 and payload type 120, sequence number, timestamp at 48 kHz, SSRC, then the
    // milliseconds since the socket opened, all big-endian, then the packet. The fake numbers
    // everyone's packets in one sequence, 20 ms apart, and gives SSRCs from 43 on.
    const message = (sequence: number, ssrc: number, elapsed: number, packet: Buffer) => {
      const hex = (value: number, bytes: number) => value.toString(16).padStart(bytes * 2, '0')
      const header = `8078${hex(sequence, 2)}${hex(sequence * 960, 4)}${hex(ssrc, 4)}`
      return `${header}${hex(elapsed, 4)}${packet.toString('hex')}`
    }
    expect(heard.audio.map(({ userId, payload }) => [userId, payload.toString('hex')])).toEqual([
      [ALICE, message(1, 43, 1_000, first)],
      [ALICE, message(4, 43, 1_000, fourth)],
      [ALICE, message(3, 43, 1_000, third)],
      [BOB, message(5, 44, 71_000, fromBob)],
    ])
  })

  it('decodes each speaker to pcm16 at the agent sample rate', async () => {
    const { voice, voiceServer } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'pcm16', sampleRate: 24_000, channels: 1 })
    await vi.waitFor(() => expect(heard.events).toEqual([{ type: 'join', user_id: ALICE }]))

    // Three 20 ms frames of a 440 Hz tone, as Discord carries it: 48 kHz stereo Opus.
    const encoder = new opus.OpusEncoder(48_000, 2)
    const frames = Array.from({ length: 3 }, (_, frame) => {
      const pcm = Buffer.alloc(960 * 4)
      for (let sample = 0; sample < 960; sample++) {
        const value = Math.round(
          8000 * Math.sin((2 * Math.PI * 440 * (frame * 960 + sample)) / 48_000),
        )
        pcm.writeInt16LE(value, sample * 4)
        pcm.writeInt16LE(value, sample * 4 + 2)
      }
      return encoder.encode(pcm)
    })
    await voiceServer.speak(ALICE, frames)

    // 20 ms at 24 kHz mono is 480 samples of 2 bytes.
    await vi.waitFor(() => expect(heard.from(ALICE)).toHaveLength(3))
    for (const pcm of heard.from(ALICE)) expect(pcm).toHaveLength(960)
    expect(heard.from(ALICE).some((pcm) => pcm.some((byte) => byte !== 0))).toBe(true)
  })

  it('only sends audio, deafened, when the notice cannot be posted', async () => {
    const { voice, voiceServer, gateway } = await start({ sendMessages: false })
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({
      receiving: false,
      reason: expect.stringContaining('Send Messages'),
    })
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    await voiceServer.speak(ALICE, speech(3, 0xa0))
    await settle()
    expect(heard.events).toEqual([])
    expect(heard.audio).toEqual([])
    for (const state of voiceStates(gateway))
      expect(state).toMatchObject({ d: { self_deaf: true } })
  })

  it('only sends audio when Discord would send the opt-out clicks to an Interactions Endpoint URL', async () => {
    const { voice, gateway } = await start({
      interactionsEndpoint: 'https://bot.example/interactions',
    })
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({
      receiving: false,
      reason: expect.stringContaining('Interactions Endpoint URL'),
    })
    // No notice whose buttons nobody could use.
    expect(gateway.rest).toEqual([])
    for (const state of voiceStates(gateway))
      expect(state).toMatchObject({ d: { self_deaf: true } })
  })

  it('says how the bot uses the audio in its own words, or that it does not say', async () => {
    const { voice, gateway } = await start()
    const join = (use?: string) => voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true, use)
    const posted = () => gateway.rest.map(({ body }) => (body as { content: string }).content)
    const OPT_OUT = 'You can opt out of having *your* voice shared with the bot below.'
    const byDefault = `Audio from this channel is being shared with a bot. The bot does not describe how it's being used. Possibilities include: AI transcriptions, storing as training data, Speech-to-Speech.\n${OPT_OUT}`

    expect(await join()).toEqual({ receiving: true })
    // Blank is no text of its own, so the notice that is up still holds.
    expect(await join(' \n ')).toEqual({ receiving: true })
    expect(posted()).toEqual([byDefault])

    // Another text is a new notice, even while receiving.
    const use = '@everyone I record this call and keep it for 30 days.'
    expect(await join(use)).toEqual({ receiving: true })
    expect(posted()).toEqual([byDefault, `${use}\n${OPT_OUT}`])
    expect(gateway.rest[1]?.body).toMatchObject({
      allowed_mentions: { parse: [] },
      components: [
        {
          components: [
            { custom_id: 'textile:voice:opt-out:bot' },
            { custom_id: 'textile:voice:opt-out:all' },
          ],
        },
      ],
    })
  })

  it.each([
    [
      'Discord refuses its text',
      'POST',
      {
        code: 50035,
        message: 'Invalid Form Body',
        errors: {
          content: {
            _errors: [
              { code: 'BASE_TYPE_MAX_LENGTH', message: 'Must be 2000 or fewer in length.' },
            ],
          },
        },
      },
      400,
      'Must be 2000 or fewer in length.',
    ],
    [
      'the bot may not check that it stays up',
      'GET',
      { code: 50001, message: 'Missing Access' },
      403,
      'Read Message History',
    ],
  ])('stops receiving on a new notice when %s', async (_, refused, body, status, reason) => {
    let refusing = false
    const { voice, gateway } = await start({
      through: (discordFetch) => async (input, init) =>
        refusing &&
        new URL(String(input)).pathname.includes('/messages') &&
        (init?.method ?? 'GET') === refused
          ? Response.json(body, { status })
          : discordFetch(input, init),
    })
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({ receiving: true })
    refusing = true
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true, 'I record this.')).toEqual({
      receiving: false,
      reason: expect.stringContaining(reason),
    })
    await vi.waitFor(() =>
      expect(voiceStates(gateway).at(-1)).toMatchObject({ d: { self_deaf: true } }),
    )
  })

  it.each([
    ['deleted', { code: 10008, message: 'Unknown Message' }, 404],
    ['edited', { edited_timestamp: '2026-12-31T12:00:00.000000+00:00' }, 200],
    ['left without its buttons', { components: [] }, 200],
  ])(
    'stops relaying once the notice is %s, until a join posts it anew',
    async (_, change, status) => {
      let changed = false
      const { voice, voiceServer, gateway, clock } = await start({
        through: (discordFetch) => async (input, init) => {
          const response = await discordFetch(input, init)
          return changed && /\/messages\/\d+$/.test(new URL(String(input)).pathname)
            ? Response.json({ ...(await response.json()), ...change }, { status })
            : response
        },
      })
      await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
      await daveReady(voiceServer)
      const { agent, socket } = await agentSocket()
      const heard = listen(agent)
      voice.attach(GUILD_ID, socket, { codec: 'opus' })
      await vi.waitFor(() => expect(heard.events).toEqual([{ type: 'join', user_id: ALICE }]))

      // Still up at the first check.
      clock.advance(NOTICE_CHECK_MS)
      await settle()
      expect(heard.events).toHaveLength(1)

      changed = true
      clock.advance(NOTICE_CHECK_MS)
      await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'leave', user_id: ALICE }))
      expect(voiceStates(gateway).at(-1)).toMatchObject({ d: { self_deaf: true } })
      await voiceServer.speak(ALICE, speech(3, 0xa0))
      await settle()
      expect(heard.audio).toEqual([])

      changed = false
      expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({ receiving: true })
      expect(gateway.rest.filter(({ path }) => path === NOTICE)).toHaveLength(2)
      await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'join', user_id: ALICE }))
    },
  )

  it('stops relaying when the bot is moved to a channel without the notice', async () => {
    const { voice, voiceServer, gateway } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    await vi.waitFor(() => expect(heard.events).toEqual([{ type: 'join', user_id: ALICE }]))

    moveBot(gateway, ELSEWHERE)
    await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'leave', user_id: ALICE }))
    await vi.waitFor(() =>
      expect(voiceStates(gateway).at(-1)).toMatchObject({
        d: { channel_id: ELSEWHERE, self_deaf: true },
      }),
    )
    await voiceServer.speak(ALICE, speech(3, 0xa0))
    await settle()
    expect(heard.audio).toEqual([])
  })

  it("forgets the old channel's people when the bot is moved while only sending", async () => {
    const { voice, voiceServer, gateway } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    moveBot(gateway, ELSEWHERE)
    await settle()

    expect(await voice.join(GUILD_ID, ELSEWHERE, true)).toEqual({ receiving: true })
    expect(gateway.rest).toContainEqual(
      expect.objectContaining({ path: `/channels/${ELSEWHERE}/messages` }),
    )
    await settle()
    expect(heard.events).toEqual([])
  })

  it('posts no notice once another host took the bot while Discord was answering', async () => {
    const asked: string[] = []
    let answer = () => {}
    const { voice, voiceServer, storage, clock, leases } = await start({
      leaseTtlMs: 15_000,
      through: (discordFetch) => async (input, init) => {
        const path = new URL(String(input)).pathname
        asked.push(path)
        if (path.endsWith('/applications/@me')) {
          await new Promise<void>((resolve) => {
            answer = resolve
          })
        }
        return discordFetch(input, init)
      },
    })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await daveReady(voiceServer)
    const receiving = voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true).catch(() => undefined)
    await vi.waitFor(() => expect(asked).toContain('/api/v10/applications/@me'))

    // This host loses storage, its REST lease expires, and another host takes the bot.
    leases.cut()
    clock.advance(15_000)
    const successor = await storage.claimLease(`bot:${BOT_ID}`, 'host-b', clock.date(), 15_000)
    expect(successor.holder).toBe('host-b')
    answer()
    await receiving

    expect(asked.filter((path) => path.endsWith('/messages'))).toEqual([])
  })

  it('lets the latest join decide while a notice is still being posted', async () => {
    // Each notice waits until the test releases it.
    const notices: Array<{ readonly path: string; readonly release: () => void }> = []
    const { voice, voiceServer, gateway } = await start({
      through: (discordFetch) => async (input, init) => {
        const path = new URL(String(input)).pathname
        if (path.endsWith('/messages')) {
          await new Promise<void>((release) => notices.push({ path, release }))
        }
        return discordFetch(input, init)
      },
    })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)
    await daveReady(voiceServer)

    // Asked to receive, then to only send, before the notice is up: sending wins.
    const receiving = voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await vi.waitFor(() => expect(notices).toHaveLength(1))
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)).toEqual({ receiving: false })
    notices[0]?.release()
    expect(await receiving).toEqual({ receiving: false })

    // Asked to receive again, then moved, before the notice is up: the new channel needs its own.
    const stale = voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await vi.waitFor(() => expect(notices).toHaveLength(2))
    moveBot(gateway, ELSEWHERE)
    await settle()
    const moved = voice.join(GUILD_ID, ELSEWHERE, true)
    await vi.waitFor(() => expect(notices).toHaveLength(3))
    expect(notices[2]?.path).toBe(`/api/v10/channels/${ELSEWHERE}/messages`)
    notices[1]?.release()
    expect(await stale).toEqual({ receiving: false })
    notices[2]?.release()
    expect(await moved).toEqual({ receiving: true })
    await vi.waitFor(() =>
      expect(voiceStates(gateway).at(-1)).toMatchObject({
        d: { channel_id: ELSEWHERE, self_deaf: false },
      }),
    )
    expect(
      voiceStates(gateway).filter(
        ({ d }) => (d as { channel_id: string }).channel_id === FAKE_VOICE_CHANNEL_ID,
      ),
    ).toEqual([expect.objectContaining({ d: expect.objectContaining({ self_deaf: true }) })])
  })

  it('names the people afresh when the bot connects to a new voice server', async () => {
    const { voice, voiceServer, gateway } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    voiceServer.connect([BOB])
    await vi.waitFor(() => joinedAll(heard.events, ALICE, BOB))

    // Discord moves the call to another voice server; Bob left while it did.
    gateway.connections[0]?.send({
      op: 0,
      t: 'VOICE_SERVER_UPDATE',
      s: 998,
      d: { guild_id: GUILD_ID, token: 'fake-voice-token-2', endpoint: voiceServer.endpoint },
    })
    await vi.waitFor(() =>
      expect(heard.events.slice(2)).toEqual([
        { type: 'leave', user_id: ALICE },
        { type: 'leave', user_id: BOB },
        { type: 'join', user_id: ALICE },
      ]),
    )
  })

  it('names the people afresh when the bot reconnects after a rejoin its shard could not send', async () => {
    // Notices go straight through until the test holds the next one.
    let holding = false
    let release = () => {}
    const { voice, voiceServer, gateway, clock } = await start({
      through: (discordFetch) => async (input, init) => {
        if (holding && new URL(String(input)).pathname.endsWith('/messages')) {
          holding = false
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return discordFetch(input, init)
      },
    })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    voiceServer.connect([BOB])
    await vi.waitFor(() => joinedAll(heard.events, ALICE, BOB))

    // Asked to receive again, the shard drops while the notice posts, so the undeafen can't reach
    // Discord: the connection loses its networking.
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)).toEqual({ receiving: false })
    holding = true
    const undeafening = voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await vi.waitFor(() => expect(holding).toBe(false))
    gateway.connections[0]?.send({ op: 7 })
    await vi.waitFor(() => expect(gateway.connections[0]?.closeCode).toBe(4000))
    release()
    expect(await undeafening).toMatchObject({ receiving: false })
    clock.advance(1_000)
    await vi.waitFor(() => expect(gateway.connections[1]?.received[0]).toMatchObject({ op: 6 }))
    gateway.connections[1]?.send({ op: 0, t: 'RESUMED', s: 2 })

    // Receiving again rejoins, and Discord puts the bot on a new voice server, where Bob isn't.
    // Only the people that server names may show.
    const shown = heard.events.length
    const receiving = voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await vi.waitFor(() =>
      expect(gateway.connections[1]?.received).toContainEqual(
        expect.objectContaining({ op: 4, d: expect.objectContaining({ self_deaf: false }) }),
      ),
    )
    gateway.connections[1]?.send({
      op: 0,
      t: 'VOICE_SERVER_UPDATE',
      s: 999,
      d: { guild_id: GUILD_ID, token: 'fake-voice-token-2', endpoint: voiceServer.endpoint },
    })
    expect(await receiving).toEqual({ receiving: true })
    await vi.waitFor(() =>
      expect(heard.events.slice(shown)).toContainEqual({ type: 'join', user_id: ALICE }),
    )
    await settle()
    expect(heard.events.slice(shown)).not.toContainEqual({ type: 'join', user_id: BOB })
  })

  it('relays nobody while the opt-out feed is down, then only those still allowed', async () => {
    const { voice, voiceServer, storage, outage } = await start({ members: [ALICE, BOB] })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    await vi.waitFor(() => expect(heard.events).toHaveLength(2))

    outage.start()
    await vi.waitFor(() =>
      expect(heard.events.slice(2)).toEqual([
        { type: 'leave', user_id: ALICE },
        { type: 'leave', user_id: BOB },
      ]),
    )
    // Alice opts out through another bot host, which this one can't hear about.
    await storage.setVoiceOptOut({ everywhere: true }, ALICE, true, CLICK)
    await voiceServer.speak(ALICE, speech(2, 0xa0))
    await voiceServer.speak(BOB, speech(2, 0xb0))
    await settle()
    expect(heard.audio).toEqual([])
    expect(heard.events).toHaveLength(4)

    outage.end()
    await vi.waitFor(() => expect(heard.events.slice(4)).toEqual([{ type: 'join', user_id: BOB }]))
    await settle()
    expect(heard.events.slice(4)).toEqual([{ type: 'join', user_id: BOB }])
  })

  it('asks afresh when receiving resumes, never relaying on an answer from before', async () => {
    const { voice, voiceServer, storage, outage, lookups } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const first = await agentSocket()
    voice.attach(GUILD_ID, first.socket, { codec: 'opus' })
    const firstHeard = listen(first.agent)
    await vi.waitFor(() => expect(firstHeard.events).toEqual([{ type: 'join', user_id: ALICE }]))

    // Only sending, the bot misses Alice's opt-out through another host during an outage.
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID)).toEqual({ receiving: false })
    outage.start()
    await storage.setVoiceOptOut({ everywhere: true }, ALICE, true, CLICK)
    outage.end()

    // Receiving again, a new socket arrives before storage answers.
    lookups.hold()
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({ receiving: true })
    const second = await agentSocket()
    const heard = listen(second.agent)
    voice.attach(GUILD_ID, second.socket, { codec: 'opus' })
    await voiceServer.speak(ALICE, speech(2, 0xa0))
    await settle()
    lookups.release()
    await settle()
    expect(heard.events).toEqual([])
    expect(heard.audio).toEqual([])
  })

  it("stores a person's next opt-out while Discord still holds the first one's reply", async () => {
    let releaseReplies = () => {}
    const replies = new Promise<void>((resolve) => {
      releaseReplies = resolve
    })
    const { gateway, storage } = await start({
      through: (discordFetch) => async (input, init) => {
        if (init?.method === 'PATCH') await replies
        return discordFetch(input, init)
      },
    })
    await vi.waitFor(() => expect(gateway.connections[0]?.received[0]).toMatchObject({ op: 2 }))

    click(gateway, ALICE, 'opt-out:bot')
    await vi.waitFor(async () =>
      expect(await storage.voiceOptedOut(BOT_ID, GUILD_ID, ALICE)).toBe(true),
    )
    click(gateway, ALICE, 'opt-out:all')
    await vi.waitFor(async () =>
      expect(await storage.voiceOptedOut(BOT_ID, '234567890123456780', ALICE)).toBe(true),
    )
    releaseReplies()
    await vi.waitFor(() =>
      expect(gateway.rest.filter(({ method }) => method === 'PATCH')).toHaveLength(2),
    )
  })

  it("posts the notice on a later join after Discord's answer about the application broke off", async () => {
    let broken = true
    const { voice } = await start({
      through: (discordFetch) => async (input, init) => {
        if (broken && new URL(String(input)).pathname.endsWith('/applications/@me')) {
          broken = false
          return new Response('{"interactions_endpoint', { status: 200 })
        }
        return discordFetch(input, init)
      },
    })
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({
      receiving: false,
      reason: expect.stringContaining("couldn't check"),
    })
    expect(await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)).toEqual({ receiving: true })
  })

  it("applies another bot host's opt-out and undo at once", async () => {
    const { voice, voiceServer, storage } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    await vi.waitFor(() => expect(heard.events).toEqual([{ type: 'join', user_id: ALICE }]))

    // What another bot host stores when someone clicks its bot's notice.
    await storage.setVoiceOptOut({ everywhere: true }, ALICE, true, CLICK)
    await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'leave', user_id: ALICE }))
    await storage.setVoiceOptOut({ everywhere: true }, ALICE, false, CLICK)
    await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'join', user_id: ALICE }))
  })

  it('drops a speaker who opts out of this bot at once, never tells workflows, and undoes it', async () => {
    const onDispatch = vi.fn()
    const { voice, voiceServer, gateway, storage } = await start({ onDispatch })
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const { agent, socket } = await agentSocket()
    const heard = listen(agent)
    voice.attach(GUILD_ID, socket, { codec: 'opus' })
    await vi.waitFor(() => expect(heard.events).toEqual([{ type: 'join', user_id: ALICE }]))

    click(gateway, ALICE, 'opt-out:bot')
    await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'leave', user_id: ALICE }))
    // Acknowledged privately at once, then the reply says what happened and offers an undo.
    await vi.waitFor(() =>
      expect(gateway.rest.slice(-2)).toMatchObject([
        {
          method: 'POST',
          path: expect.stringMatching(/^\/interactions\/\d+\/interaction-token-\d+\/callback$/),
          body: { type: 5, data: { flags: 64 } },
        },
        {
          method: 'PATCH',
          path: `/webhooks/${BOT_ID}/interaction-token-${clicks}/messages/@original`,
          body: { components: [{ components: [{ label: 'Undo' }] }] },
        },
      ]),
    )
    expect(await storage.voiceOptedOut(BOT_ID, GUILD_ID, ALICE)).toBe(true)
    expect(await storage.voiceOptedOut(BOT_ID, '234567890123456780', ALICE)).toBe(false)
    await voiceServer.speak(ALICE, speech(3, 0xa0))
    await settle()
    expect(heard.audio).toEqual([])

    click(gateway, ALICE, await undoOn(gateway, 1))
    await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'join', user_id: ALICE }))
    await vi.waitFor(() =>
      expect(gateway.rest.slice(-2)).toMatchObject([
        { method: 'POST', body: { type: 6 } },
        { method: 'PATCH', body: { components: [] } },
      ]),
    )
    expect(await storage.voiceOptedOut(BOT_ID, GUILD_ID, ALICE)).toBe(false)
    const after = speech(2, 0xa1)
    await voiceServer.speak(ALICE, after)
    await vi.waitFor(() => expect(heard.from(ALICE)).toEqual(after))

    const dispatched = onDispatch.mock.calls.map(([, event]) => event)
    expect(dispatched).toContain('READY')
    expect(dispatched).not.toContain('INTERACTION_CREATE')
  })

  it('undoes an opt-out only with the button its own reply showed that person', async () => {
    const { gateway, storage } = await start()
    await vi.waitFor(() => expect(gateway.connections[0]?.received[0]).toMatchObject({ op: 2 }))
    const optedOut = () => storage.voiceOptedOut(BOT_ID, GUILD_ID, ALICE)
    click(gateway, ALICE, 'opt-out:all')
    const older = await undoOn(gateway, 1)
    click(gateway, BOB, 'opt-out:all')
    const bobs = await undoOn(gateway, 2)
    click(gateway, ALICE, 'opt-out:all')
    const shown = await undoOn(gateway, 3)

    let count = 3
    for (const other of ['undo:all', 'undo:all:0', older, bobs]) {
      click(gateway, ALICE, other)
      count += 1
      await vi.waitFor(() => expect(replies(gateway)).toHaveLength(count))
      expect(replies(gateway).at(-1)).toEqual({
        content: expect.stringContaining(
          'press "Opt out of all Textile bots" under my voice notice again',
        ),
        components: [],
      })
      expect(await optedOut()).toBe(true)
    }

    // A second click on the right one, before the first is answered, says the same.
    click(gateway, ALICE, shown)
    click(gateway, ALICE, shown)
    await vi.waitFor(() => expect(replies(gateway)).toHaveLength(count + 2))
    for (const reply of replies(gateway).slice(-2))
      expect(reply.content).toBe('Textile bots can relay your voice again.')
    expect(await optedOut()).toBe(false)
  })

  it('keeps a speaker who opted out of every bot out of later sessions until they undo it', async () => {
    const { voice, voiceServer, gateway, storage } = await start()
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await daveReady(voiceServer)
    const first = await agentSocket()
    const firstHeard = listen(first.agent)
    voice.attach(GUILD_ID, first.socket, { codec: 'opus' })
    await vi.waitFor(() => expect(firstHeard.events).toEqual([{ type: 'join', user_id: ALICE }]))
    click(gateway, ALICE, 'opt-out:all')
    await vi.waitFor(() =>
      expect(firstHeard.events.at(-1)).toEqual({ type: 'leave', user_id: ALICE }),
    )
    expect(await storage.voiceOptedOut('456789012345678901', '234567890123456780', ALICE)).toBe(
      true,
    )

    // A new session reads the opt-out from storage.
    voice.leave(GUILD_ID)
    await voice.join(GUILD_ID, FAKE_VOICE_CHANNEL_ID, true)
    await vi.waitFor(() =>
      expect(voiceServer.received.filter(({ op }) => op === 23)).toHaveLength(2),
    )
    const second = await agentSocket()
    const heard = listen(second.agent)
    voice.attach(GUILD_ID, second.socket, { codec: 'opus' })
    // Someone connects mid-call.
    voiceServer.connect([BOB])
    await vi.waitFor(() => expect(heard.events).toEqual([{ type: 'join', user_id: BOB }]))
    await voiceServer.speak(ALICE, speech(3, 0xa0))
    await settle()
    expect(heard.audio).toEqual([])
    expect(heard.events).toEqual([{ type: 'join', user_id: BOB }])

    click(gateway, ALICE, await undoOn(gateway, 1))
    await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'join', user_id: ALICE }))
    voiceServer.disconnectMember(BOB)
    await vi.waitFor(() => expect(heard.events.at(-1)).toEqual({ type: 'leave', user_id: BOB }))
  })
})

describe('the audio format an agent asks for', () => {
  it.each([
    ['codec=opus', { codec: 'opus' }],
    ['codec=opus-rtp', { codec: 'opus-rtp' }],
    ['codec=pcm16&sample_rate=24000', { codec: 'pcm16', sampleRate: 24_000, channels: 1 }],
    [
      'codec=pcm16&sample_rate=48000&channels=2',
      { codec: 'pcm16', sampleRate: 48_000, channels: 2 },
    ],
    // Opus encodes only these rates natively; anything else would need a resampler.
    ['codec=pcm16&sample_rate=44100', 'pcm16 needs sample_rate'],
    ['codec=pcm16', 'pcm16 needs sample_rate'],
    ['codec=pcm16&sample_rate=16000&channels=3', 'channels must be 1 or 2.'],
    ['codec=mp3', 'codec must be "opus", "opus-rtp", or "pcm16".'],
    ['', 'codec must be "opus", "opus-rtp", or "pcm16".'],
  ])('%s', (query, expected) => {
    const format = parseAudioFormat(new URLSearchParams(query))
    if (typeof expected === 'string') expect(format).toContain(expected)
    else expect(format).toEqual(expected)
  })
})
