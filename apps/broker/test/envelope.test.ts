import {
  createSecretVault,
  createTokenVault,
  deriveVaultKeys,
  resealStoredEnvelopes,
} from '@textile/bot-host'
import { repositoryContext } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it } from 'vitest'
import { importKeys, openEnvelope, sealEnvelope } from '../src/envelope.ts'

const BOT_ID = '345678901234567890'
const VAULT_KEY = Buffer.alloc(32, 3)
const keys = deriveVaultKeys(VAULT_KEY)
const imported = (...keys: ReadonlyArray<Buffer>) =>
  importKeys(keys.map((key) => key.toString('base64')).join())

it('opens, with only the token key, the token a bot host sealed', async () => {
  const storage = await inMemoryStorage()
  await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(
    BOT_ID,
    'private-bot-token',
  )
  const sealed = (await storage.loadBot(BOT_ID))?.sealedToken ?? ''
  const tokenKey = await imported(keys.token)

  expect(await openEnvelope(tokenKey, BOT_ID, sealed, 'token')).toBe('private-bot-token')
  // The bot ID is authenticated, so the envelope opens for no other bot.
  await expect(openEnvelope(tokenKey, '345678901234567891', sealed, 'token')).rejects.toThrow()
  // Nor under the vault key itself, which the broker never holds, or the secret key.
  await expect(openEnvelope(await imported(VAULT_KEY), BOT_ID, sealed, 'token')).rejects.toThrow()
  await expect(openEnvelope(await imported(keys.secret), BOT_ID, sealed, 'token')).rejects.toThrow()
  await storage.close()
})

it('opens, with only the secret key, the workflow secret a bot host sealed, as itself only', async () => {
  const storage = await inMemoryStorage()
  await createSecretVault(VAULT_KEY, storage, { derivedKeys: true }).set(
    BOT_ID,
    'API_KEY',
    'private-api-key',
  )
  const [{ sealedValue = '' } = {}] = await storage.loadSealedSecrets(BOT_ID, ['API_KEY'])
  const secretKey = await imported(keys.secret)

  expect(await openEnvelope(secretKey, `secret:${BOT_ID}:API_KEY`, sealedValue, 'secret')).toBe(
    'private-api-key',
  )
  // Another secret's context, or the token key, doesn't open it.
  await expect(
    openEnvelope(secretKey, `secret:${BOT_ID}:OTHER`, sealedValue, 'secret'),
  ).rejects.toThrow()
  await expect(
    openEnvelope(await imported(keys.token), `secret:${BOT_ID}:API_KEY`, sealedValue, 'secret'),
  ).rejects.toThrow()
  await storage.close()
})

it('seals, with only the secret key, a workflow secret bot hosts open, as itself only', async () => {
  const storage = await inMemoryStorage()
  const secretKey = await imported(keys.secret)
  const sealed = await sealEnvelope(secretKey, `secret:${BOT_ID}:API_KEY`, 'private-api-key')
  await storage.storeSealedSecret(BOT_ID, 'API_KEY', sealed)
  const vault = createSecretVault(VAULT_KEY, storage, { derivedKeys: true })

  expect(await vault.load(BOT_ID, ['API_KEY'])).toEqual(new Map([['API_KEY', 'private-api-key']]))
  // Copied under another name, it opens for neither.
  await storage.storeSealedSecret(BOT_ID, 'OTHER', sealed)
  await expect(vault.load(BOT_ID, ['OTHER'])).rejects.toThrow()
  await storage.close()
})

it('keeps a trusted repository open to the broker as the vault key changes', async () => {
  const storage = await inMemoryStorage()
  const NEW = Buffer.alloc(32, 5)
  const context = repositoryContext(BOT_ID, 'entry')
  const seal = await sealEnvelope(await imported(keys.secret), context, 'the repository')
  await storage.trustRepository(BOT_ID, { id: 'entry', repository: 'octo/bot', seal })

  const options = { derivedKeys: true, alsoOpens: [VAULT_KEY] }
  expect(await resealStoredEnvelopes(NEW, storage, options)).toMatchObject({ resealed: 1, left: 0 })

  const [stored] = await storage.trustedRepositories(BOT_ID)
  const newKey = await imported(deriveVaultKeys(NEW).secret)
  expect(await openEnvelope(newKey, context, stored?.seal ?? '', 'seal')).toBe('the repository')
  await storage.close()
})

it('keeps every token and secret open to bot hosts and the broker while the vault key changes', async () => {
  const storage = await inMemoryStorage()
  const OLD = Buffer.alloc(32, 4)
  const NEW = Buffer.alloc(32, 5)
  /** What `TOKEN_VAULT_KEY` holds at each step, as ops/production.md changes it. */
  const STEPS = [[OLD], [OLD, NEW], [NEW, OLD], [NEW]] as const
  /** A bot host and the broker at step `at`. */
  const processAt = async (at: number) => {
    const [key, ...alsoOpens] = STEPS[at] ?? STEPS[0]
    const options = { derivedKeys: true, alsoOpens }
    const derived = [key, ...alsoOpens].map(deriveVaultKeys)
    const secretKeys = await imported(...derived.map(({ secret }) => secret))
    const tokenKeys = await imported(...derived.map(({ token }) => token))
    const context = `secret:${BOT_ID}:API_KEY`
    const tokens = createTokenVault(key, storage, options)
    const secrets = createSecretVault(key, storage, options)
    return {
      reseal: () => resealStoredEnvelopes(key, storage, options),
      storeToken: (token: string) => tokens.store(BOT_ID, token),
      setSecret: [
        (value: string) => secrets.set(BOT_ID, 'API_KEY', value),
        async (value: string) =>
          storage.storeSealedSecret(
            BOT_ID,
            'API_KEY',
            await sealEnvelope(secretKeys, context, value),
          ),
      ],
      /** The token and secret as the bot host reads them, then as the broker does. */
      read: async () => {
        const sealedToken = (await storage.loadBot(BOT_ID))?.sealedToken ?? ''
        const [{ sealedValue = '' } = {}] = await storage.loadSealedSecrets(BOT_ID, ['API_KEY'])
        return [
          (await tokens.load(BOT_ID))?.token,
          (await secrets.load(BOT_ID, ['API_KEY'])).get('API_KEY'),
          await openEnvelope(tokenKeys, BOT_ID, sealedToken, 'token'),
          await openEnvelope(secretKeys, context, sealedValue, 'secret'),
        ]
      },
    }
  }

  // Stored before envelopes named their key.
  await (await processAt(0)).storeToken('token-0')
  const named = (await storage.loadBot(BOT_ID))?.sealedToken ?? ''
  await storage.storeSealedToken(BOT_ID, named.split('.').slice(0, 4).join('.'), 'mark')
  await (await processAt(0)).setSecret[0]?.('secret-0')

  // Forward, back from each step, and forward to the end. Between two steps, some processes have
  // moved and some haven't, in any order.
  let written = 0
  const path = [0, 1, 0, 1, 2, 1, 2, 3, 2, 3]
  for (const [at, next] of path.slice(1).map((next, i) => [path[i] ?? 0, next] as const)) {
    const mixed = [await processAt(at), await processAt(next)]
    const readable = async () => {
      const [first, second] = await Promise.all(mixed.map(({ read }) => read()))
      expect(first).toEqual(second)
      return first
    }
    await readable()
    for (const writer of mixed) {
      for (const setSecret of writer.setSecret) {
        written += 1
        await writer.storeToken(`token-${written}`)
        await setSecret(`secret-${written}`)
        const pair = [`token-${written}`, `secret-${written}`]
        expect(await readable()).toEqual([...pair, ...pair])
      }
    }
    // The last bot host to restart leaves nothing under another key.
    expect(await mixed[1]?.reseal()).toMatchObject({ left: 0 })
    await readable()
  }

  // Skipping the step where the new key only opens is what locks a process out.
  await (await processAt(0)).storeToken('token-again')
  await (await processAt(2)).reseal()
  await expect((await processAt(0)).read()).rejects.toThrow('No key here opens')
  await storage.close()
})
