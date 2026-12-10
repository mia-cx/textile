/**
 * What central shares with bot hosts, in WebCrypto, since the bot host package (native Opus, `ws`)
 * can't bundle into a Worker. Each matches its `@textile/bot-host` twin exactly, which the tests
 * check: bot hosts open what this seals, and both sides pick the same owner.
 */

const encoder = new TextEncoder()

const sha256 = async (text: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

/** The bot host that owns `key`, by rendezvous hashing over the hosts' names, as `ownerOf` does. */
export const ownerOf = async (
  hosts: ReadonlyArray<string>,
  key: string,
): Promise<string | undefined> => {
  let owner: { host: string; weight: bigint } | undefined
  for (const host of hosts) {
    const weight = new DataView((await sha256(`${host}\n${key}`)).buffer).getBigUint64(0)
    if (
      owner === undefined ||
      weight > owner.weight ||
      (weight === owner.weight && host < owner.host)
    )
      owner = { host, weight }
  }
  return owner?.host
}

/** A token's mark, which storage keeps beside it, as `tokenMark` makes it. */
export const tokenMark = async (token: string) => base64url(await sha256(token))

const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/
const SNOWFLAKE = /^\d{17,20}$/

/**
 * The bot ID a Discord bot token names in its first segment, base64 of the decimal ID. It only
 * routes the request: the owning bot host checks the token with Discord before acting on it.
 */
export const botIdFromToken = (token: string): string | undefined => {
  const [segment = ''] = token.split('.')
  if (!BASE64.test(segment)) return undefined
  const id = Buffer.from(segment, 'base64').toString('utf8')
  return SNOWFLAKE.test(id) ? id : undefined
}

const IV_BYTES = 12
const TAG_BYTES = 16
/** The version of envelopes sealed under the handoff key itself, as `createHandoff` seals them. */
const VERSION = 'v1'

/**
 * Seals tokens for bot hosts, as `createHandoff(secret).seal` does: AES-256-GCM under a key
 * derived from the secret central and bot hosts share, with the bot ID as authenticated data.
 */
export const handoffSealer = (secret: string) => {
  const key = crypto.subtle
    .importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey'])
    .then((material) =>
      crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new Uint8Array(),
          info: encoder.encode('textile bot handoff'),
        },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt'],
      ),
    )
  return async (botId: string, token: string) => {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(botId), tagLength: TAG_BYTES * 8 },
        await key,
        encoder.encode(token),
      ),
    )
    // WebCrypto appends the tag; the envelope puts it before the ciphertext.
    const ciphertext = sealed.subarray(0, sealed.length - TAG_BYTES)
    const tag = sealed.subarray(sealed.length - TAG_BYTES)
    return [VERSION, ...[iv, tag, ciphertext].map(base64url)].join('.')
  }
}
