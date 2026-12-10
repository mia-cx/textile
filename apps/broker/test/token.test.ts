import { createTokenVault, deriveVaultKeys } from '@textile/bot-host'
import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it } from 'vitest'
import { importTokenKey, openToken } from '../src/token.ts'

const BOT_ID = '345678901234567890'
const VAULT_KEY = Buffer.alloc(32, 3)

it('opens, with only the token key, the token a bot host sealed', async () => {
  const storage = await inMemoryStorage()
  await createTokenVault(VAULT_KEY, storage, { derivedKeys: true }).store(
    BOT_ID,
    'private-bot-token',
  )
  const sealed = (await storage.loadBot(BOT_ID))?.sealedToken ?? ''
  const tokenKey = await importTokenKey(deriveVaultKeys(VAULT_KEY).token.toString('base64'))

  expect(await openToken(tokenKey, BOT_ID, sealed)).toBe('private-bot-token')
  // The bot ID is authenticated, so the envelope opens for no other bot.
  await expect(openToken(tokenKey, '345678901234567891', sealed)).rejects.toThrow()
  // Nor under the vault key itself, which the broker never holds.
  await expect(
    openToken(await importTokenKey(VAULT_KEY.toString('base64')), BOT_ID, sealed),
  ).rejects.toThrow()
  await storage.close()
})
