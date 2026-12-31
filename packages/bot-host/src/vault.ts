import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import type {
  BotGateway,
  BotOnline,
  BotRanAs,
  Fence,
  OnlineBot,
  Storage,
  StoredBot,
} from '@textile/storage'
import type { ShardSession } from './shard.ts'

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
/** Envelopes sealed under the vault key itself. */
const ROOT = 'v1'
/** Envelopes sealed under a key derived from the vault key for one kind of secret. */
const DERIVED = 'v2'

/**
 * The keys bot tokens, Gateway sessions, and workflow secrets are sealed under, derived from the
 * vault key. The broker on Cloudflare holds only `token` and `secret`, so it can call Discord as a
 * bot and answer its workflows' secret reads, but never resume a session.
 */
export const deriveVaultKeys = (vaultKey: Buffer) => {
  const derive = (info: string) => Buffer.from(hkdfSync('sha256', vaultKey, '', info, KEY_BYTES))
  return {
    token: derive('textile bot token'),
    session: derive('textile gateway session'),
    secret: derive('textile workflow secret'),
  }
}

/** The vault keys the broker holds, by the names its Worker secrets take. */
export const BROKER_KEYS = { BOT_TOKEN_KEY: 'token', WORKFLOW_SECRET_KEY: 'secret' } as const

/** Marks a token's sessions, so none outlives it: a replaced token's late saves never resume. */
export const tokenMark = (token: string) => createHash('sha256').update(token).digest('base64url')

/** A stored bot, its token opened. */
export interface VaultBot extends Omit<StoredBot, 'sealedToken'> {
  readonly token: string
}

/** An online bot, its token opened. */
export interface KnownBot extends BotOnline, BotGateway {
  readonly botId: string
  readonly token: string
}

/** An online bot, its token and the sessions its shards left resumable opened. */
export interface OnlineVaultBot extends KnownBot {
  readonly sessions: ReadonlyMap<number, ShardSession>
}

/** Stores bot tokens and their shards' Gateway sessions encrypted at rest, and decrypts them. */
export interface TokenVault {
  /** Store a bot's token. A replaced token takes the bot offline and ends its sessions. */
  readonly store: (botId: string, token: string) => Promise<void>
  /** Throws when the vault key differs from the one that sealed the token. */
  readonly load: (botId: string) => Promise<VaultBot | undefined>
  /** Give a token stored before tokens had marks its mark, while `token` is still stored. */
  readonly mark: (botId: string, token: string) => Promise<void>
  /**
   * `setBotOnline`, while `token` is still the bot's stored token: an answer for a replaced token
   * says nothing about its successor. Resolves whether it changed.
   */
  readonly setOnline: (
    botId: string,
    token: string,
    online: BotOnline,
    onlyHeld?: boolean,
  ) => Promise<boolean>
  /** `reshardBot`, while `token` is still the bot's stored token. Resolves whether it changed. */
  readonly reshard: (
    botId: string,
    token: string,
    from: number,
    to: Omit<BotOnline, 'until'>,
  ) => Promise<boolean>
  /** `setBotOffline`, while `token` is still the bot's stored token. Resolves whether it changed. */
  readonly setOffline: (
    botId: string,
    token: string,
    options: {
      readonly rejectedCode?: number
      readonly ranAs?: BotRanAs
    },
  ) => Promise<boolean>
  /** Store a shard's resumable session while `fence` holds. The bot's token must be stored first. */
  readonly storeSession: (
    botId: string,
    shardId: number,
    session: ShardSession,
    fence: Fence,
  ) => Promise<void>
  readonly clearSession: (botId: string, shardId: number, fence: Fence) => Promise<void>
  /** Every online bot. Throws when the vault key differs from the one that sealed it. */
  readonly loadOnline: () => Promise<ReadonlyArray<OnlineVaultBot>>
  /** The online bots a check-in read, opened. Throws as `loadOnline` does. */
  readonly openOnline: (bots: ReadonlyArray<Omit<OnlineBot, 'sessions'>>) => ReadonlyArray<KnownBot>
}

/**
 * AES-256-GCM under 32-byte keys. An envelope starts with its key's version: `seal` uses
 * `current`, and `open` any key in `keys`. `context` is authenticated data: an envelope opens only
 * under the context it was sealed with.
 */
const envelopes = (current: string, keys: Readonly<Record<string, Buffer>>) => {
  const sealing = keys[current]
  if (sealing === undefined) throw new Error(`No vault key has version ${current}.`)
  const seal = (context: string, plaintext: string) => {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv(ALGORITHM, sealing, iv).setAAD(Buffer.from(context))
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const parts = [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64url'))
    return [current, ...parts].join('.')
  }
  const open = (context: string, sealed: string) => {
    const [version = '', iv, tag, ciphertext] = sealed.split('.')
    const key = keys[version]
    if (key === undefined || iv === undefined || tag === undefined || ciphertext === undefined) {
      throw new Error(`Unrecognised vault envelope for ${context}.`)
    }
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64url'), {
      authTagLength: TAG_BYTES,
    })
      .setAAD(Buffer.from(context))
      .setAuthTag(Buffer.from(tag, 'base64url'))
    const plaintext = [decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]
    return Buffer.concat(plaintext).toString('utf8')
  }
  return { seal, open }
}

export interface VaultOptions {
  /**
   * Seal under the derived keys, and seal again each envelope found under `key` itself, so the
   * broker can open it. Off, the vault still opens both kinds but seals as bot hosts before it did,
   * so a rolling upgrade's older hosts read everything the newer ones write. Turn it on once every
   * bot host runs this version.
   */
  readonly derivedKeys?: boolean
  /** Operator-facing failures to seal an envelope again. Never receives what it holds. */
  readonly log?: (message: string) => void
}

/**
 * Seals an envelope found under the vault key itself again under its kind's derived key, in the
 * background and once per process, so a read never waits on it, and a storage Worker that can't
 * seal again yet only costs a log line.
 */
const backgroundResealer = (log: (message: string) => void) => {
  const tried = new Set<string>()
  return (sealed: string, what: string, reseal: () => Promise<void>) => {
    if (sealed.startsWith(`${DERIVED}.`) || tried.has(sealed)) return
    tried.add(sealed)
    reseal().catch((error: unknown) =>
      log(`${what} was not sealed again under its derived key: ${String(error)}`),
    )
  }
}

/**
 * Stores bots' workflow secrets sealed like their tokens, so storage only ever holds ciphertext.
 * The bot ID and secret name are authenticated data, so an envelope opens only as the secret it
 * was sealed for. Envelopes under `key` itself and under the secret key from `deriveVaultKeys`
 * both open.
 */
export const createSecretVault = (
  key: Buffer,
  storage: Storage,
  { derivedKeys = false, log = () => {} }: VaultOptions = {},
) => {
  const { seal, open } = envelopes(derivedKeys ? DERIVED : ROOT, {
    [ROOT]: key,
    [DERIVED]: deriveVaultKeys(key).secret,
  })
  const reseal = backgroundResealer(log)
  return {
    set: (botId: string, name: string, value: string) =>
      storage.storeSealedSecret(botId, name, seal(secretContext(botId, name), value)),
    delete: (botId: string, name: string) => storage.deleteSecret(botId, name),
    list: (botId: string) => storage.listSecrets(botId),
    /** The values of the secrets among `names` that the bot has set, opened. */
    load: async (botId: string, names: ReadonlyArray<string>) =>
      new Map(
        (await storage.loadSealedSecrets(botId, names)).map(({ name, sealedValue }) => {
          const context = secretContext(botId, name)
          const value = open(context, sealedValue)
          if (derivedKeys) {
            reseal(sealedValue, `Bot ${botId}'s secret ${name}`, () =>
              storage.resealSecret(botId, name, sealedValue, seal(context, value)),
            )
          }
          return [name, value]
        }),
      ),
  }
}

/**
 * The authenticated data of a workflow secret's envelope. Bot IDs are digits only, so no secret
 * context can equal a token's or a session's. The broker opens secrets under the same context.
 */
export const secretContext = (botId: string, name: string) => `secret:${botId}:${name}`

/**
 * Seals every stored token and workflow secret still under the vault key itself again under its
 * derived key, so the broker opens each without waiting for a bot host to read it first. Bot hosts
 * run it in the background when they start with derived keys on; every host may, since each
 * envelope is replaced only while it is unchanged. A failure is logged, and the envelope stays as
 * it was until the next start or read. Resolves how many it sealed again.
 */
export const resealStoredEnvelopes = async (
  key: Buffer,
  storage: Storage,
  log: (message: string) => void,
) => {
  const derived = deriveVaultKeys(key)
  const tokens = envelopes(DERIVED, { [ROOT]: key, [DERIVED]: derived.token })
  const secrets = envelopes(DERIVED, { [ROOT]: key, [DERIVED]: derived.secret })
  const legacy = await storage.envelopesSealedAs(`${ROOT}.`)
  const resealing = [
    ...legacy.tokens.map(({ botId, sealedToken }) => ({
      what: `Bot ${botId}'s token`,
      reseal: () =>
        storage.resealToken(
          botId,
          sealedToken,
          tokens.seal(botId, tokens.open(botId, sealedToken)),
        ),
    })),
    ...legacy.secrets.map(({ botId, name, sealedValue }) => {
      const context = secretContext(botId, name)
      return {
        what: `Bot ${botId}'s secret ${name}`,
        reseal: () =>
          storage.resealSecret(
            botId,
            name,
            sealedValue,
            secrets.seal(context, secrets.open(context, sealedValue)),
          ),
      }
    }),
  ]
  let resealed = 0
  for (const { what, reseal } of resealing) {
    try {
      await reseal()
      resealed += 1
    } catch (error) {
      log(`${what} was not sealed again under its derived key: ${String(error)}`)
    }
  }
  return resealed
}

/** Seals an agent call's token for bot hosts, as central passes it to them through storage. */
export interface Handoff {
  readonly seal: (botId: string, token: string) => string
  /** Throws for an envelope sealed for another bot, or under another secret. */
  readonly open: (botId: string, sealed: string) => string
}

/**
 * Handoffs under a key derived from `secret`, which central and bot hosts share, with the bot ID
 * as authenticated data.
 */
export const createHandoff = (secret: string): Handoff =>
  envelopes(ROOT, {
    [ROOT]: Buffer.from(hkdfSync('sha256', secret, '', 'textile bot handoff', KEY_BYTES)),
  })

/**
 * Seals tokens and sessions with `envelopes`. The bot ID, and for sessions the shard ID, are
 * authenticated data, so an envelope copied to another bot's row, or between columns, fails to
 * open. Envelopes under `key` itself and under the keys from `deriveVaultKeys` both open.
 */
export const createTokenVault = (
  key: Buffer,
  storage: Storage,
  { derivedKeys = false, log = () => {} }: VaultOptions = {},
): TokenVault => {
  const derived = deriveVaultKeys(key)
  const sealing = derivedKeys ? DERIVED : ROOT
  const tokens = envelopes(sealing, { [ROOT]: key, [DERIVED]: derived.token })
  const sessions = envelopes(sealing, { [ROOT]: key, [DERIVED]: derived.session })
  // Bot IDs are digits only, so no session context can equal a token's.
  const sessionContext = (botId: string, shardId: number) => `session:${botId}:${shardId}`
  const reseal = backgroundResealer(log)
  /** The token in `sealed`, sealed again under the token key if it isn't yet. */
  const opened = (botId: string, sealed: string) => {
    const token = tokens.open(botId, sealed)
    if (derivedKeys) {
      reseal(sealed, `Bot ${botId}'s token`, () =>
        storage.resealToken(botId, sealed, tokens.seal(botId, token)),
      )
    }
    return token
  }
  /** The envelope of `token` as stored, if it still is. Each store seals afresh. */
  const sealedAs = async (botId: string, token: string) => {
    const stored = await storage.loadBot(botId)
    if (stored === undefined || tokens.open(botId, stored.sealedToken) !== token) return undefined
    return stored.sealedToken
  }
  return {
    store: (botId, token) =>
      storage.storeSealedToken(botId, tokens.seal(botId, token), tokenMark(token)),
    load: async (botId) => {
      const stored = await storage.loadBot(botId)
      if (stored === undefined) return undefined
      const { sealedToken, ...bot } = stored
      return { ...bot, token: opened(botId, sealedToken) }
    },
    mark: async (botId, token) => {
      const sealedToken = await sealedAs(botId, token)
      if (sealedToken !== undefined) await storage.markToken(botId, sealedToken, tokenMark(token))
    },
    setOnline: async (botId, token, online, onlyHeld) => {
      const sealedToken = await sealedAs(botId, token)
      return sealedToken !== undefined && storage.setBotOnline(botId, sealedToken, online, onlyHeld)
    },
    reshard: async (botId, token, from, to) => {
      const sealedToken = await sealedAs(botId, token)
      return sealedToken !== undefined && storage.reshardBot(botId, sealedToken, from, to)
    },
    setOffline: async (botId, token, options) => {
      const sealedToken = await sealedAs(botId, token)
      return sealedToken !== undefined && storage.setBotOffline(botId, { ...options, sealedToken })
    },
    storeSession: (botId, shardId, session, fence) =>
      storage.storeSealedSession(
        botId,
        shardId,
        sessions.seal(sessionContext(botId, shardId), JSON.stringify(session)),
        fence,
      ),
    clearSession: (botId, shardId, fence) => storage.deleteSession(botId, shardId, fence),
    openOnline: (bots) =>
      bots.map(({ sealedToken, ...bot }) => ({ ...bot, token: opened(bot.botId, sealedToken) })),
    loadOnline: async () =>
      (await storage.loadOnlineBots()).map(({ sealedToken, sessions: shards, ...bot }) => {
        const token = opened(bot.botId, sealedToken)
        const madeWith = tokenMark(token)
        return {
          ...bot,
          token,
          sessions: new Map(
            shards.flatMap(({ shardId, sealedSession }) => {
              // Sessions sealed before they carried intents read without them, and so resume nothing.
              const {
                sessionId,
                resumeGatewayUrl,
                sequence,
                intents,
                stale,
                ...made
              }: ShardSession = JSON.parse(
                sessions.open(sessionContext(bot.botId, shardId), sealedSession),
              )
              if (made.madeWith !== madeWith) return []
              // Every bot ran one shard until sessions carried the count.
              if ((made.shardCount ?? 1) !== bot.shardCount) return []
              const session = { sessionId, resumeGatewayUrl, sequence, intents, madeWith }
              return [[shardId, stale === true ? { ...session, stale } : session]]
            }),
          ),
        }
      }),
  }
}
