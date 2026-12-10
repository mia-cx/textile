// "textile" as agent code sees it: what a workflow has beyond discord.js. CommonJS, like the
// script itself. Every call is a fetch, which reaches only the broker.

const KV_URL = 'https://kv.textile.internal/'

const kvCall = async (method, key, body) => {
  if (typeof key !== 'string' || key === '') throw new TypeError('A KV key is a non-empty string.')
  // A query parameter, since URL parsing would drop a key like "." or ".." from the path.
  const response = await fetch(`${KV_URL}?key=${encodeURIComponent(key)}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
  })
  if (response.ok || (method === 'GET' && response.status === 404)) return response
  throw new Error((await response.json()).message)
}

/** The workflow's own key-value store. Values are anything JSON can hold. */
exports.kv = {
  /** The value stored under `key`, or undefined. */
  async get(key) {
    const response = await kvCall('GET', key)
    return response.status === 404 ? undefined : response.json()
  },
  async set(key, value) {
    const json = JSON.stringify(value)
    if (json === undefined) throw new TypeError('A KV value must be JSON-serializable.')
    await kvCall('PUT', key, json)
  },
  async delete(key) {
    await kvCall('DELETE', key)
  },
}

/**
 * The bot's D1 database, bound as `DB` to the user Worker of a revision that declares it, which
 * the entry module hands over as each request starts. A workerd process on a bot host has none.
 */
let database
Object.defineProperty(exports, 'useDatabase', {
  value: (binding) => {
    database = binding
  },
})

const bound = () => {
  if (database !== undefined) return database
  throw new Error(
    "This workflow has no database. Publish it with `database: true` to use the bot's database. It is there only where workflows run as user Workers on Workers for Platforms, not on a self-hosted runner.",
  )
}

/**
 * The bot's D1 database, shared by every workflow of the bot that declares it, with D1's own API.
 * `batch` runs its statements as one transaction.
 */
exports.db = {
  prepare: (query) => bound().prepare(query),
  batch: (statements) => bound().batch(statements),
  exec: (query) => bound().exec(query),
  withSession: (constraint) => bound().withSession(constraint),
}

const SECRETS_URL = 'https://secrets.textile.internal/'

/**
 * Every secret value this run has read, which the entry module redacts from console output. A run
 * gets its own workerd process, so this holds one run's values, of the secrets it declared.
 */
const loaded = new Set()
Object.defineProperty(exports, 'loadedSecrets', { value: loaded })

/** The bot's secrets that the workflow declared when it was published. */
exports.secrets = {
  /** The value of secret `name`. Throws when the workflow didn't declare it or it isn't set. */
  async get(name) {
    if (typeof name !== 'string' || name === '') {
      throw new TypeError('A secret name is a non-empty string.')
    }
    const response = await fetch(`${SECRETS_URL}?name=${encodeURIComponent(name)}`)
    if (!response.ok) throw new Error((await response.json()).message)
    // A JSON string, since text() would strip a leading byte-order mark from the value.
    const value = await response.json()
    loaded.add(value)
    return value
  },
}
