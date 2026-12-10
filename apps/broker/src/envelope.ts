/**
 * Opens what the bot hosts' vault (packages/bot-host/src/vault.ts) sealed under a key derived from
 * the vault key, with WebCrypto: a bot token under `BOT_TOKEN_KEY`, with the bot ID as its
 * context, and a workflow secret under `WORKFLOW_SECRET_KEY`, with `secret:<bot ID>:<name>`. A
 * `v2` envelope is `v2.<iv>.<tag>.<ciphertext>` in base64url, AES-256-GCM with the context as
 * authenticated data. A `v1` envelope, sealed under the vault key itself, can't open here until a
 * bot host seals it again.
 */
import type { webcrypto } from 'node:crypto'

const DERIVED = 'v2'
type CryptoKey = webcrypto.CryptoKey

/** A derived key from its Worker secret, in base64. */
export const importKey = (base64: string): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', Buffer.from(base64, 'base64'), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ])

const IV_BYTES = 12
const TAG_BYTES = 16

/** `value` sealed under `key` for `context`, as a bot host's vault seals under a derived key. */
export const sealEnvelope = async (key: CryptoKey, context: string, value: string) => {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: Buffer.from(context), tagLength: TAG_BYTES * 8 },
      key,
      new TextEncoder().encode(value),
    ),
  )
  // WebCrypto puts the tag after the ciphertext; the envelope puts it first.
  const ciphertext = sealed.subarray(0, sealed.length - TAG_BYTES)
  const tag = sealed.subarray(sealed.length - TAG_BYTES)
  return [
    DERIVED,
    ...[iv, tag, ciphertext].map((part) => Buffer.from(part).toString('base64url')),
  ].join('.')
}

/** What `sealed` holds; `what` names it in the error when it isn't sealed under a derived key. */
export const openEnvelope = async (
  key: CryptoKey,
  context: string,
  sealed: string,
  what: string,
) => {
  const [version, iv, tag, ciphertext] = sealed.split('.')
  if (version !== DERIVED || iv === undefined || tag === undefined || ciphertext === undefined) {
    throw new Error(
      `${what} is not sealed under its derived key yet; a bot host seals it again when it next reads it.`,
    )
  }
  // WebCrypto takes GCM's tag at the end of the ciphertext.
  const sealedBytes = Buffer.concat([
    Buffer.from(ciphertext, 'base64url'),
    Buffer.from(tag, 'base64url'),
  ])
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(iv, 'base64url'), additionalData: Buffer.from(context) },
    key,
    sealedBytes,
  )
  return new TextDecoder().decode(plaintext)
}
