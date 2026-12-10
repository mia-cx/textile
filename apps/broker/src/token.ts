/**
 * Opens a bot token the bot hosts' vault sealed (packages/bot-host/src/vault.ts) under the token
 * key, with WebCrypto. A `v2` envelope is `v2.<iv>.<tag>.<ciphertext>` in base64url, AES-256-GCM
 * with the bot ID as authenticated data. The broker holds only the token key, so a `v1` envelope,
 * sealed under the vault key itself, can't open here until a bot host seals it again.
 */
import type { webcrypto } from 'node:crypto'

const DERIVED = 'v2'
type CryptoKey = webcrypto.CryptoKey

/** The token key from `BOT_TOKEN_KEY`, in base64. */
export const importTokenKey = (base64: string): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', Buffer.from(base64, 'base64'), 'AES-GCM', false, ['decrypt'])

export const openToken = async (key: CryptoKey, botId: string, sealed: string) => {
  const [version, iv, tag, ciphertext] = sealed.split('.')
  if (version !== DERIVED || iv === undefined || tag === undefined || ciphertext === undefined) {
    throw new Error(
      `Bot ${botId}'s token is not sealed under the token key yet; a bot host seals it again once the bot is online.`,
    )
  }
  // WebCrypto takes GCM's tag at the end of the ciphertext.
  const sealedBytes = Buffer.concat([
    Buffer.from(ciphertext, 'base64url'),
    Buffer.from(tag, 'base64url'),
  ])
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(iv, 'base64url'), additionalData: Buffer.from(botId) },
    key,
    sealedBytes,
  )
  return new TextDecoder().decode(plaintext)
}
