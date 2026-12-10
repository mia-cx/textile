import { createSecretVault, createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it } from 'vitest'
import { importKey, openEnvelope, sealEnvelope } from '../src/envelope.ts'

const BOT_ID = '345678901234567890'
const VAULT_KEY = Buffer.alloc(32, 3)
const keys = deriveVaultKeys(VAULT_KEY)
const imported = (key: Buffer) => importKey(key.toString('base64'))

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
