import { createCipheriv, randomBytes } from 'node:crypto'
import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it } from 'vitest'
import { createSecretVault, createTokenVault, tokenMark } from '../src/vault.ts'

const BOT_ID = '111111111111111111'
const ONLINE = { shardCount: 1, gatewayUrl: 'wss://gateway.discord.test', until: 1_000 }
const LEASE = `shard:${BOT_ID}:0`

it('stores bot tokens that only the vault key can read', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)

  await vault.store(BOT_ID, 'private-bot-token')

  expect((await storage.loadBot(BOT_ID))?.sealedToken).not.toContain('private-bot-token')
  expect((await vault.load(BOT_ID))?.token).toBe('private-bot-token')
  await expect(createTokenVault(Buffer.alloc(32, 2), storage).load(BOT_ID)).rejects.toThrow()
  await storage.close()
})

it('stores workflow secrets that only the vault key can read, each only as itself', async () => {
  const storage = await inMemoryStorage()
  const vault = createSecretVault(Buffer.alloc(32, 1), storage)

  await vault.set(BOT_ID, 'API_KEY', 'private-api-key')
  await vault.set(BOT_ID, 'OTHER', 'other-value')

  const [sealed] = await storage.loadSealedSecrets(BOT_ID, ['API_KEY'])
  expect(sealed?.sealedValue).not.toContain('private-api-key')
  expect(await vault.load(BOT_ID, ['API_KEY', 'MISSING'])).toEqual(
    new Map([['API_KEY', 'private-api-key']]),
  )
  await expect(
    createSecretVault(Buffer.alloc(32, 2), storage).load(BOT_ID, ['API_KEY']),
  ).rejects.toThrow()
  // An envelope copied to another secret's row doesn't open there.
  await storage.storeSealedSecret(BOT_ID, 'OTHER', sealed?.sealedValue ?? '')
  await expect(vault.load(BOT_ID, ['OTHER'])).rejects.toThrow()
  await storage.close()
})

it('keeps the sealed token out of a failed write', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  await storage.close()

  const failure = await vault.store(BOT_ID, 'private-bot-token').catch((e) => e)

  expect(failure).toBeInstanceOf(Error)
  expect(failure.message).not.toContain('v2.')
})

/** A token as the vault sealed it before tokens had a key of their own: under the vault key. */
const sealedUnderVaultKey = (key: Buffer, botId: string, token: string) => {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(botId))
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return ['v1', iv, cipher.getAuthTag(), ciphertext]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.')
}

it('seals a token stored under the vault key again under the token key once it reads it', async () => {
  const storage = await inMemoryStorage()
  const key = Buffer.alloc(32, 1)
  await storage.storeSealedToken(BOT_ID, sealedUnderVaultKey(key, BOT_ID, 'old-bot-token'))
  const vault = createTokenVault(key, storage)
  await vault.setOnline(BOT_ID, 'old-bot-token', ONLINE)

  expect((await vault.loadOnline())[0]?.token).toBe('old-bot-token')

  const resealed = (await storage.loadBot(BOT_ID))?.sealedToken ?? ''
  expect(resealed).toMatch(/^v2\./)
  // Still online, with its token unchanged: resealing is not storing a new token.
  expect(await vault.loadOnline()).toMatchObject([{ botId: BOT_ID, token: 'old-bot-token' }])
  await storage.close()
})

it('stores shard sessions that only the vault key can read, alongside their token', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  const session = {
    sessionId: 'private-session-id',
    resumeGatewayUrl: 'wss://resume.discord.test',
    sequence: 42,
    intents: 129,
    madeWith: tokenMark('private-bot-token'),
  }

  await vault.store(BOT_ID, 'private-bot-token')
  await vault.setOnline(BOT_ID, 'private-bot-token', ONLINE)
  const FENCE = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1_000)).hold }
  await vault.storeSession(BOT_ID, 0, session, FENCE)

  const sealed = JSON.stringify(await storage.loadOnlineBots())
  expect(sealed).not.toContain('private-session-id')
  expect(sealed).not.toContain('resume.discord.test')
  expect(await vault.loadOnline()).toEqual([
    {
      botId: BOT_ID,
      token: 'private-bot-token',
      ...ONLINE,
      intents: 0,
      held: false,
      presence: null,
      sessions: new Map([[0, session]]),
    },
  ])
  await expect(createTokenVault(Buffer.alloc(32, 2), storage).loadOnline()).rejects.toThrow()

  await vault.clearSession(BOT_ID, 0, FENCE)
  expect((await vault.loadOnline())[0]?.sessions).toEqual(new Map())
  await storage.close()
})

it('keeps a shard’s session from a host that no longer holds its lease', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  const session = {
    sessionId: 'new-owner',
    resumeGatewayUrl: 'wss://resume.discord.test',
    sequence: 9,
    intents: 0,
    madeWith: tokenMark('private-bot-token'),
  }
  await vault.store(BOT_ID, 'private-bot-token')
  await vault.setOnline(BOT_ID, 'private-bot-token', ONLINE)
  const FENCE = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1)).hold }
  const b = await storage.claimLease(LEASE, 'host-b', 1, 1_000)
  await vault.storeSession(BOT_ID, 0, session, { lease: LEASE, hold: b.hold })

  // Host a's last writes land after host b took the shard.
  await vault.storeSession(BOT_ID, 0, { ...session, sessionId: 'old-owner', sequence: 3 }, FENCE)
  await vault.clearSession(BOT_ID, 0, FENCE)

  expect((await vault.loadOnline())[0]?.sessions).toEqual(new Map([[0, session]]))
  await storage.close()
})

it('keeps a replaced token’s refusal and Gateway answer from its successor', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  await vault.store(BOT_ID, 'old-token')
  // Another host stores a new token between this host's read and its write.
  const racing = createTokenVault(Buffer.alloc(32, 1), {
    ...storage,
    loadBot: async (botId) => {
      const stored = await storage.loadBot(botId)
      await vault.store(botId, 'new-token')
      return stored
    },
  })

  expect(await racing.setOffline(BOT_ID, 'old-token', { rejectedCode: 4004 })).toBe(false)
  expect(await racing.setOnline(BOT_ID, 'old-token', ONLINE)).toBe(false)

  expect(await vault.load(BOT_ID)).toMatchObject({ token: 'new-token', rejectedCode: null })
  expect(await vault.loadOnline()).toEqual([])
  await storage.close()
})

it('brings a bot online once, keeping the sessions its shards saved', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  const session = {
    sessionId: 's',
    resumeGatewayUrl: 'wss://resume.discord.test',
    sequence: 1,
    intents: 0,
    madeWith: tokenMark('private-bot-token'),
  }
  await vault.store(BOT_ID, 'private-bot-token')
  expect(await vault.setOnline(BOT_ID, 'private-bot-token', ONLINE)).toBe(true)
  const FENCE = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1_000)).hold }
  await vault.storeSession(BOT_ID, 0, session, FENCE)

  // A second host's answer from Discord lands late.
  const late = { ...ONLINE, gatewayUrl: 'wss://late.discord.test' }
  expect(await vault.setOnline(BOT_ID, 'private-bot-token', late)).toBe(false)

  expect(await vault.loadOnline()).toMatchObject([{ ...ONLINE, sessions: new Map([[0, session]]) }])
  await storage.close()
})

it('never resumes a session made on a replaced token', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  const session = {
    sessionId: 'old-token-session',
    resumeGatewayUrl: 'wss://resume.discord.test',
    sequence: 5,
    intents: 0,
    madeWith: tokenMark('old-token'),
  }
  await vault.store(BOT_ID, 'old-token')
  const FENCE = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1_000)).hold }

  await vault.store(BOT_ID, 'new-token')
  // The old token's shard saves late, while its host still holds the lease.
  await vault.storeSession(BOT_ID, 0, session, FENCE)
  await vault.setOnline(BOT_ID, 'new-token', ONLINE)

  expect((await vault.loadOnline())[0]?.sessions).toEqual(new Map())
  await storage.close()
})
