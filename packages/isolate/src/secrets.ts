import type { RevisionTerms, SealedFor, SecretSummary } from '@textile/storage'
import { ACTIVITY_CLIENT_SECRET } from './activities.ts'
import type { Broker } from './broker.ts'

/**
 * A bot's workflow secrets, sealed at rest by the host that holds the vault key. Nothing here
 * returns a value except `load`, which only runs read through.
 */
export interface SecretVault {
  readonly set: (botId: string, name: string, value: string) => Promise<void>
  /** False when the bot has no secret by that name. */
  readonly delete: (botId: string, name: string) => Promise<boolean>
  readonly list: (botId: string) => Promise<ReadonlyArray<SecretSummary>>
  /** The values of the secrets among `names` that the bot has set. */
  readonly load: (
    botId: string,
    names: ReadonlyArray<string>,
  ) => Promise<ReadonlyMap<string, string>>
  /** Seal what a revision is and may do, as it's published, for storage to keep with it. */
  readonly sealTerms: (revision: SealedFor, terms: RevisionTerms) => Promise<string>
}

/** A secret's name: uppercase letters, digits, and underscores, as an environment variable's. */
export const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/
export const SECRET_VALUE_LIMIT_BYTES = 8 * 1024

/**
 * Where the `textile` module asks for a secret, naming it in the `name` query parameter. The value
 * comes back as a JSON string.
 */
const SECRETS_HOST = 'secrets.textile.internal'

const failure = (status: number, message: string) => Response.json({ code: 0, message }, { status })

/**
 * `broker`, with the `textile` module's secret reads answered for one run. The run reads only the
 * secrets in `declared`, never `ACTIVITY_CLIENT_SECRET`, all unsealed by `load` on its first read; every value unsealed joins
 * `hidden`, which its logs, errors, and KV failures are redacted of. `onFailure` hears why a load
 * failed.
 */
export const withSecrets = (
  broker: Broker,
  declared: ReadonlyArray<string>,
  load: () => Promise<ReadonlyMap<string, string>>,
  hidden: string[],
  onFailure: (error: unknown) => void,
): Broker => {
  let values: Promise<ReadonlyMap<string, string>> | undefined
  const unsealed = () => {
    if (values !== undefined) return values
    const loading = load().then((loaded) => {
      hidden.push(...loaded.values())
      return loaded
    })
    // A failed load is tried again on the next read.
    loading.catch(() => {
      if (values === loading) values = undefined
    })
    values = loading
    return loading
  }
  return async (request) => {
    const url = new URL(request.url)
    if (url.hostname !== SECRETS_HOST) return broker(request)
    if (request.method !== 'GET') return failure(405, 'Secrets are read with GET.')
    const name = url.searchParams.get('name') ?? ''
    // Only Textile's Activity sign-in reads it, whatever a revision published before the name was
    // reserved declared.
    if (name === ACTIVITY_CLIENT_SECRET) {
      return failure(
        403,
        `${ACTIVITY_CLIENT_SECRET} is reserved for Textile's Activity sign-in; no workflow can read it.`,
      )
    }
    if (!declared.includes(name)) {
      return failure(
        403,
        `The workflow did not declare secret ${name}. Publish it with ${name} in \`secrets\`.`,
      )
    }
    try {
      const value = (await unsealed()).get(name)
      return value === undefined
        ? failure(404, `Secret ${name} is not set. Set it with discord_secret_set.`)
        : Response.json(value)
    } catch (error) {
      onFailure(error)
      return failure(503, "The bot's secrets are unavailable. Try again later.")
    }
  }
}
