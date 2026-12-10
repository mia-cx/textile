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
