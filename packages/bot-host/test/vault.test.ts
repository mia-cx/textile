import { createDecipheriv } from 'node:crypto'
import { type Storage, sealContext } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it } from 'vitest'
import {
  createSecretVault,
  createTokenVault,
  deriveVaultKeys,
  resealStoredEnvelopes,
  tokenMark,
} from '../src/vault.ts'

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
  expect(failure.message).not.toContain('v1.')
})

const KEY = Buffer.alloc(32, 1)

it('seals as hosts before it did until derived keys are on, so a rolling upgrade reads both ways', async () => {
  const storage = await inMemoryStorage()
  const upgraded = createTokenVault(KEY, storage, { derivedKeys: true })
  const before = createTokenVault(KEY, storage)

  await before.store(BOT_ID, 'old-bot-token')
  expect((await storage.loadBot(BOT_ID))?.sealedToken).toMatch(/^v1\./)
  expect((await upgraded.load(BOT_ID))?.token).toBe('old-bot-token')

  await upgraded.store(BOT_ID, 'new-bot-token')
  expect((await storage.loadBot(BOT_ID))?.sealedToken).toMatch(/^v2\./)
  expect((await before.load(BOT_ID))?.token).toBe('new-bot-token')
  await storage.close()
})

it('seals a token found under the vault key again under the token key, in the background', async () => {
  const storage = await inMemoryStorage()
  await createTokenVault(KEY, storage).store(BOT_ID, 'old-bot-token')
  const vault = createTokenVault(KEY, storage, { derivedKeys: true })
  await vault.setOnline(BOT_ID, 'old-bot-token', ONLINE)

  expect((await vault.loadOnline())[0]?.token).toBe('old-bot-token')

  await expect.poll(async () => (await storage.loadBot(BOT_ID))?.sealedToken).toMatch(/^v2\./)
  // Still online, with its token unchanged: sealing again is not storing a new token.
  expect(await vault.loadOnline()).toMatchObject([{ botId: BOT_ID, token: 'old-bot-token' }])
  await storage.close()
})

it('reads a token while a storage Worker older than resealToken refuses to seal it again', async () => {
  const storage = await inMemoryStorage()
  await createTokenVault(KEY, storage).store(BOT_ID, 'old-bot-token')
  await createTokenVault(KEY, storage).setOnline(BOT_ID, 'old-bot-token', ONLINE)
  const logged: string[] = []
  const vault = createTokenVault(
    KEY,
    {
      ...storage,
      resealToken: () => Promise.reject(new Error('Storage resealToken failed: 404 No method')),
    },
    { derivedKeys: true, log: (message) => logged.push(message) },
  )

  expect((await vault.loadOnline())[0]?.token).toBe('old-bot-token')
  expect((await vault.loadOnline())[0]?.token).toBe('old-bot-token')

  // Tried once per process, and reported, never thrown at the read.
  await expect.poll(() => logged).toHaveLength(1)
  expect(logged[0]).not.toContain('old-bot-token')
  expect((await storage.loadBot(BOT_ID))?.sealedToken).toMatch(/^v1\./)
  await storage.close()
})

const sealedSecret = async (storage: Storage) =>
  (await storage.loadSealedSecrets(BOT_ID, ['API_KEY']))[0]?.sealedValue

it('seals a secret found under the vault key again under the secret key, in the background', async () => {
  const storage = await inMemoryStorage()
  await createSecretVault(KEY, storage).set(BOT_ID, 'API_KEY', 'private-api-key')
  expect(await sealedSecret(storage)).toMatch(/^v1\./)
  const [before] = await storage.listSecrets(BOT_ID)

  const vault = createSecretVault(KEY, storage, { derivedKeys: true })
  expect(await vault.load(BOT_ID, ['API_KEY'])).toEqual(new Map([['API_KEY', 'private-api-key']]))

  await expect.poll(() => sealedSecret(storage)).toMatch(/^v2\./)
  // Still the same secret, set when it was: sealing again is not setting it.
  expect(await vault.load(BOT_ID, ['API_KEY'])).toEqual(new Map([['API_KEY', 'private-api-key']]))
  expect(await storage.listSecrets(BOT_ID)).toEqual([before])
  // Hosts from before the derived keys still read what the switched-on ones set.
  await vault.set(BOT_ID, 'API_KEY', 'rotated-api-key')
  expect(await createSecretVault(KEY, storage).load(BOT_ID, ['API_KEY'])).toEqual(
    new Map([['API_KEY', 'rotated-api-key']]),
  )
  await storage.close()
})

it('seals every stored token and secret under the vault key again, unread, and nothing else', async () => {
  const storage = await inMemoryStorage()
  const OTHER_BOT = '222222222222222222'
  await createTokenVault(KEY, storage).store(BOT_ID, 'old-bot-token')
  await createSecretVault(KEY, storage).set(BOT_ID, 'API_KEY', 'private-api-key')
  await createSecretVault(KEY, storage, { derivedKeys: true }).set(OTHER_BOT, 'NEW', 'new-value')
  const logged: string[] = []

  const options = { derivedKeys: true, log: (message: string) => logged.push(message) }
  expect(await resealStoredEnvelopes(KEY, storage, options)).toMatchObject({ resealed: 2, left: 0 })

  expect(await storage.envelopesSealedAs('v1.')).toEqual({ tokens: [], secrets: [], revisions: [] })
  expect(await createTokenVault(KEY, storage).load(BOT_ID)).toMatchObject({
    token: 'old-bot-token',
  })
  expect(await createSecretVault(KEY, storage).load(BOT_ID, ['API_KEY'])).toEqual(
    new Map([['API_KEY', 'private-api-key']]),
  )
  expect(logged).toEqual([])
  // Run again, as every bot host does when it starts, it finds nothing left to do.
  expect(await resealStoredEnvelopes(KEY, storage, options)).toMatchObject({ resealed: 0, left: 0 })
  await storage.close()
})

it('reads a secret while a storage Worker older than resealSecret refuses to seal it again', async () => {
  const storage = await inMemoryStorage()
  await createSecretVault(KEY, storage).set(BOT_ID, 'API_KEY', 'private-api-key')
  const logged: string[] = []
  const vault = createSecretVault(
    KEY,
    {
      ...storage,
      resealSecret: () => Promise.reject(new Error('Storage resealSecret failed: 404 No method')),
    },
    { derivedKeys: true, log: (message) => logged.push(message) },
  )

  for (const _ of [1, 2]) {
    expect(await vault.load(BOT_ID, ['API_KEY'])).toEqual(new Map([['API_KEY', 'private-api-key']]))
  }

  await expect.poll(() => logged).toHaveLength(1)
  expect(logged[0]).not.toContain('private-api-key')
  expect(await sealedSecret(storage)).toMatch(/^v1\./)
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

it('leaves out a session made under another shard count than the bot has now', async () => {
  const storage = await inMemoryStorage()
  const vault = createTokenVault(Buffer.alloc(32, 1), storage)
  const { shardCount } = ONLINE
  const session = {
    sessionId: 'old-count',
    resumeGatewayUrl: 'wss://resume.discord.test',
    sequence: 42,
    intents: 0,
    madeWith: tokenMark('private-bot-token'),
    shardCount,
  }
  await vault.store(BOT_ID, 'private-bot-token')
  await vault.setOnline(BOT_ID, 'private-bot-token', ONLINE)
  const { hold } = await storage.claimLease(LEASE, 'host-a', 0, 1_000)
  await vault.storeSession(BOT_ID, 0, session, { lease: LEASE, hold })
  expect((await vault.loadOnline())[0]?.sessions.size).toBe(1)

  // A host that hasn't heard of the new count saves its shard once more.
  const to = { shardCount: shardCount + 1, gatewayUrl: 'wss://new' }
  expect(await vault.reshard(BOT_ID, 'private-bot-token', shardCount, to)).toBe(true)
  await vault.storeSession(BOT_ID, 0, { ...session, sequence: 43 }, { lease: LEASE, hold })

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

const NEW_KEY = Buffer.alloc(32, 2)

it('brings a bot online whose token another host seals again meanwhile', async () => {
  const storage = await inMemoryStorage()
  await createTokenVault(KEY, storage).store(BOT_ID, 'private-bot-token')
  const vault = createTokenVault(
    KEY,
    {
      ...storage,
      setBotOnline: async (...args) => {
        // Between this host's read of the token and its write.
        await resealStoredEnvelopes(NEW_KEY, storage, { alsoOpens: [KEY] })
        return storage.setBotOnline(...args)
      },
    },
    { alsoOpens: [NEW_KEY] },
  )

  expect(await vault.setOnline(BOT_ID, 'private-bot-token', ONLINE)).toBe(true)
  expect((await vault.loadOnline())[0]?.token).toBe('private-bot-token')
  // Not for a token since replaced.
  expect(await vault.setOffline(BOT_ID, 'another-token', { rejectedCode: 4004 })).toBe(false)
  await storage.close()
})

it('seals revisions’ terms again as the vault key changes, still as they were published', async () => {
  const storage = await inMemoryStorage()
  const { workflowId, revision } = await storage.publishWorkflow({
    botId: BOT_ID,
    name: 'greeter',
    source: '',
    packages: [],
    grants: { operations: [], families: [], hosts: [], agents: [] },
    events: [],
    intents: 0,
    route: true,
    schedules: [],
    actorId: BOT_ID,
  })
  const sealed = { botId: BOT_ID, workflowId, revision }
  const terms = {
    code: 'a',
    activity: null,
    grants: { operations: [], families: ['message'], hosts: [], agents: [] },
    secrets: [],
    database: false,
  }
  const before = await createSecretVault(KEY, storage, { derivedKeys: true }).sealTerms(
    sealed,
    terms,
  )
  await storage.sealRevision(workflowId, revision, null, before)

  const changed = await resealStoredEnvelopes(NEW_KEY, storage, {
    derivedKeys: true,
    alsoOpens: [KEY],
  })

  expect(changed).toMatchObject({ resealed: 1, left: 0 })
  const seal = (await storage.loadWorkflowRevision(BOT_ID, 'greeter', revision))?.seal ?? ''
  expect(seal).toMatch(new RegExp(`^v2\\..*\\.${changed.secretKeyId}$`))
  const [, iv = '', tag = '', ciphertext = ''] = seal.split('.')
  const opening = createDecipheriv(
    'aes-256-gcm',
    deriveVaultKeys(NEW_KEY).secret,
    Buffer.from(iv, 'base64url'),
  )
    .setAAD(Buffer.from(sealContext(sealed)))
    .setAuthTag(Buffer.from(tag, 'base64url'))
  const opened = Buffer.concat([
    opening.update(Buffer.from(ciphertext, 'base64url')),
    opening.final(),
  ])
  expect(JSON.parse(opened.toString())).toEqual(terms)
  await storage.close()
})

it('keeps a bot whose Gateway session was sealed under a key that is gone', async () => {
  const storage = await inMemoryStorage()
  const logged: string[] = []
  await createTokenVault(NEW_KEY, storage).store(BOT_ID, 'private-bot-token')
  await createTokenVault(NEW_KEY, storage).setOnline(BOT_ID, 'private-bot-token', ONLINE)
  const fence = { lease: LEASE, hold: (await storage.claimLease(LEASE, 'host-a', 0, 1_000)).hold }
  const session = { sessionId: 'private-session-id', resumeGatewayUrl: '', sequence: 1, intents: 0 }
  await createTokenVault(KEY, storage).storeSession(BOT_ID, 0, session, fence)

  const vault = createTokenVault(NEW_KEY, storage, { log: (message) => logged.push(message) })
  expect(await vault.loadOnline()).toMatchObject([
    { token: 'private-bot-token', sessions: new Map() },
  ])
  expect(logged).toEqual([expect.stringContaining('starts a new Gateway session')])
  await storage.close()
})
