/**
 * Opens and seals as the bot hosts' vault (packages/bot-host/src/vault.ts) does under keys derived
 * from the vault key, with WebCrypto: a bot token under `BOT_TOKEN_KEY`, with the bot ID as its
 * context, and a workflow secret under `WORKFLOW_SECRET_KEY`, with `secret:<bot ID>:<name>`. A
 * `v2` envelope is `v2.<iv>.<tag>.<ciphertext>.<key ID>` in base64url, AES-256-GCM with the context
 * as authenticated data; one from before envelopes named their key has no ID. A `v1` envelope,
 * sealed under the vault key itself, can't open here until a bot host seals it again.
 */
import { createHash, type webcrypto } from 'node:crypto'

const DERIVED = 'v2'

/** A derived key, and the ID its envelopes end with. */
interface DerivedKey {
  readonly key: webcrypto.CryptoKey
  readonly id: string
}

const KEY_ID_BYTES = 6

/**
 * The derived keys in a Worker secret, each in base64, with commas between: the first seals, and the
 * rest only open, while the vault key is changed.
 */
export const importKeys = async (
  text: string,
): Promise<readonly [DerivedKey, ...ReadonlyArray<DerivedKey>]> => {
  const [first = '', ...rest] = text.split(',')
  const imported = async (base64: string): Promise<DerivedKey> => {
    const raw = Buffer.from(base64, 'base64')
    const hash = createHash('sha256').update('textile key id').update(raw).digest()
    return {
      key: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
      id: hash.subarray(0, KEY_ID_BYTES).toString('base64url'),
    }
  }
  return [await imported(first), ...(await Promise.all(rest.map(imported)))]
}

type DerivedKeys = Awaited<ReturnType<typeof importKeys>>

const IV_BYTES = 12
const TAG_BYTES = 16

/** `value` sealed under the first of `keys` for `context`, as a bot host's vault seals it. */
export const sealEnvelope = async ([{ key, id }]: DerivedKeys, context: string, value: string) => {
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
    id,
  ].join('.')
}

/**
 * What `sealed` holds, opened with the one of `keys` it names, or for one that names none, whichever
 * opens it. `what` names it in the error when it isn't sealed under a derived key.
 */
export const openEnvelope = async (
  keys: DerivedKeys,
  context: string,
  sealed: string,
  what: string,
) => {
  const [version, iv, tag, ciphertext, id] = sealed.split('.')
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
  const params = {
    name: 'AES-GCM',
    iv: Buffer.from(iv, 'base64url'),
    additionalData: Buffer.from(context),
  }
  let failure = new Error(`${what} is sealed under a key the broker doesn't hold.`)
  for (const key of keys) {
    if (id !== undefined && key.id !== id) continue
    try {
      return new TextDecoder().decode(await crypto.subtle.decrypt(params, key.key, sealedBytes))
    } catch (cause) {
      failure = new Error(`${what} does not open.`, { cause })
    }
  }
  throw failure
}
