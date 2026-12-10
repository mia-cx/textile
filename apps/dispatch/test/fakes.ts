/**
 * Stand-ins for what the dispatch Worker and the broker reach on Cloudflare and Discord, as
 * Workers in the same Miniflare. See "Local development and tests" in
 * apps/docs/research/workers-for-platforms.md.
 */

/** The token the fake API accepts for uploads to the namespace. */
export const NAMESPACE_TOKEN = 'namespace-token'
/** The token the fake API accepts for D1. */
export const D1_TOKEN = 'd1-token'
/**
 * The local D1 databases the fake API hands out as it creates them, in order, each bound to the
 * fake under its own name, which serves as its ID.
 */
export const D1_POOL = ['D1_0', 'D1_1', 'D1_2', 'D1_3'] as const

/**
 * Cloudflare, as far as the dispatch Worker sees it: the script upload and D1 APIs (its outbound
 * service), and the dispatch namespace (its `DISPATCHER`). Uploaded Workers load with workerd's
 * Worker Loader, one isolate serving overlapping requests, and each run's `globalOutbound` is
 * `Outbound`, which hands every request to the
 * bot's `Bot` object with the run's parameters, as the broker's own outbound handler does. A D1
 * binding in an upload's metadata binds the pool database its ID names. `GET /__uploads` lists
 * what was uploaded, and `GET /__databases` every database created and each creation asked for.
 */
export const fakeCloudflare = `
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers'

const scripts = new Map()
const UPLOAD = /^\\/client\\/v4\\/accounts\\/[^/]+\\/workers\\/dispatch\\/namespaces\\/[^/]+\\/scripts\\/([^/]+)$/
/** How long each upload takes, which \`PUT /__delay?ms=\` sets, and each deletion, \`?delete=\`. */
let uploadMs = 0
let deleteMs = 0

const D1 = /^\\/client\\/v4\\/accounts\\/[^/]+\\/d1\\/database(?:\\/([^/]+)\\/query)?$/
const POOL = ${JSON.stringify(D1_POOL)}
const databases = []
let creations = 0

const ok = (result) => Response.json({ success: true, errors: [], result })
const failed = (status, message) => Response.json({ success: false, errors: [{ message }] }, { status })

/** Cloudflare's D1 API: create, list by name, and query, as the dispatch Worker calls it. */
const d1 = async (request, env, url, id) => {
  if (request.headers.get('authorization') !== 'Bearer ${D1_TOKEN}') return failed(403, 'Authentication error')
  if (id !== undefined) {
    if (!databases.some((database) => database.uuid === id)) return failed(404, 'No such database')
    const { sql, params } = await request.json()
    try {
      const { results, meta } = await env[id].prepare(sql).bind(...params).all()
      return ok([{ results, success: true, meta }])
    } catch (error) {
      return failed(400, String(error))
    }
  }
  if (request.method === 'GET') {
    return ok(databases.filter(({ name }) => name === url.searchParams.get('name')))
  }
  creations += 1
  const { name, primary_location_hint: location } = await request.json()
  if (databases.some((database) => database.name === name)) {
    return failed(400, 'A database with that name already exists')
  }
  const database = { uuid: POOL[databases.length], name, location }
  databases.push(database)
  return ok(database)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/__uploads') {
      return Response.json([...scripts.values()].map(({ name, metadata }) => ({ name, metadata })))
    }
    if (url.pathname === '/__databases') return Response.json({ databases, creations })
    const database = url.pathname.match(D1)
    if (database !== null) return d1(request, env, url, database[1])
    if (url.pathname === '/__delay') {
      uploadMs = Number(url.searchParams.get('ms') ?? uploadMs)
      deleteMs = Number(url.searchParams.get('delete') ?? deleteMs)
      return new Response(null, { status: 204 })
    }
    // The namespace's scripts, filtered by one tag, as \`?tags=<tag>:yes\` or \`:no\`.
    if (request.method === 'GET' && url.pathname.endsWith('/scripts')) {
      const [tag, wanted] = (url.searchParams.get('tags') ?? '').split(':')
      const result = [...scripts.values()]
        .filter(({ metadata }) => (metadata.tags ?? []).includes(tag) === (wanted === 'yes'))
        .map(({ name }) => ({ id: name }))
      return Response.json({ success: true, errors: [], result })
    }
    const match = url.pathname.match(UPLOAD)
    if (match !== null && request.method === 'DELETE') {
      await new Promise((resolve) => setTimeout(resolve, deleteMs))
      scripts.delete(match[1])
      return Response.json({ success: true, errors: [], result: null })
    }
    if (match === null || request.method !== 'PUT') {
      return Response.json({ success: false, errors: [{ message: 'No such route' }] }, { status: 404 })
    }
    if (request.headers.get('authorization') !== 'Bearer ${NAMESPACE_TOKEN}') {
      return Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 })
    }
    const form = await request.formData()
    const metadata = JSON.parse(form.get('metadata'))
    const modules = {}
    for (const [name, value] of form) {
      if (name === 'metadata') continue
      const source = await value.text()
      modules[name] = value.type === 'application/javascript+module' ? { js: source } : { cjs: source }
    }
    await new Promise((resolve) => setTimeout(resolve, uploadMs))
    scripts.set(match[1], { name: match[1], metadata, modules })
    return Response.json({ success: true, errors: [], result: {} })
  },
}

/**
 * The run each isolate serves now, by isolate. Cloudflare passes each request's outbound
 * parameters; an isolate's globalOutbound here is fixed when it loads, so it reads the latest run
 * given for it. Overlapping runs then share one run ID, which only secret redaction uses.
 */
const current = new Map()

export class Outbound extends WorkerEntrypoint {
  fetch(request) {
    const run = current.get(this.ctx.props.isolate)
    return this.env.BOT.get(this.env.BOT.idFromName(run.botId)).serve(request, run)
  }
}

class UserWorker extends RpcTarget {
  #entrypoint
  constructor(entrypoint) {
    super()
    this.#entrypoint = entrypoint
  }
  fetch(request) {
    return this.#entrypoint.fetch(request)
  }
}

export class Namespace extends WorkerEntrypoint {
  get(name, _args, options) {
    const script = scripts.get(name)
    if (script === undefined) throw new Error('Worker not found: ' + name)
    // One isolate per user Worker and its runs' grants, reused across requests, as Cloudflare may.
    // Each run's own ID and deadline don't make it another isolate.
    const { runId, deadline, ...grants } = options.outbound.run
    const isolate = name + ':' + JSON.stringify(grants)
    current.set(isolate, options.outbound.run)
    const worker = this.env.LOADER.get(isolate, () => ({
      compatibilityDate: script.metadata.compatibility_date,
      compatibilityFlags: script.metadata.compatibility_flags,
      mainModule: script.metadata.main_module,
      modules: script.modules,
      env: Object.fromEntries(
        script.metadata.bindings
          .filter(({ type }) => type === 'd1')
          .map(({ name, id }) => [name, this.env[id]]),
      ),
      globalOutbound: this.ctx.exports.Outbound({ props: { isolate } }),
    }))
    return new UserWorker(worker.getEntrypoint())
  }
}
`

/**
 * Discord's REST API, as the broker's outbound service. It answers the bot's user and message
 * creation, and `GET https://calls.test/` lists every request it received. After
 * `PUT https://calls.test/limit?seconds=<n>`, each message it creates exhausts its rate-limit
 * bucket for that long; `seconds=0` stops it.
 */
export const fakeDiscord = (bot: { readonly id: string; readonly username: string }) => `
const calls = []
let limitSeconds = 0

export default {
  async fetch(request) {
    const url = new URL(request.url)
    if (url.hostname === 'calls.test' && url.pathname === '/limit') {
      limitSeconds = Number(url.searchParams.get('seconds'))
      return new Response(null, { status: 204 })
    }
    if (url.hostname === 'calls.test') return Response.json(calls)
    const body = await request.text()
    calls.push({
      method: request.method,
      url: url.href,
      authorization: request.headers.get('authorization'),
      body,
    })
    if (url.pathname === '/api/v10/users/@me') {
      return Response.json({ id: '${bot.id}', username: '${bot.username}', discriminator: '0', avatar: null, bot: true })
    }
    // An interaction's answer, which carries its own token and never the bot's.
    if (/^\\/api\\/v10\\/interactions\\/\\d+\\/[^/]+\\/callback$/.test(url.pathname)) {
      return new Response(null, { status: 204 })
    }
    const message = url.pathname.match(/^\\/api\\/v10\\/channels\\/(\\d+)\\/messages$/)
    if (message !== null && request.method === 'POST') {
      const exhausted = limitSeconds === 0 ? {} : {
        'x-ratelimit-bucket': 'messages',
        'x-ratelimit-limit': '1',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset-after': String(limitSeconds),
        'x-ratelimit-reset': String(Date.now() / 1000 + limitSeconds),
      }
      return Response.json(
        { id: '900000000000000001', channel_id: message[1], content: JSON.parse(body).content },
        { headers: exhausted },
      )
    }
    return Response.json({ code: 0, message: '404: Not Found' }, { status: 404 })
  },
}
`

/** The secret the fake bundling Worker expects. */
export const BUNDLER_SECRET = 'bundler-secret'

/**
 * The bundling Worker (apps/bundler), as the dispatch Worker's `BUNDLER` binding reaches it. It
 * answers every build with `bundle`, and `GET /__requests` lists what it was asked.
 */
export const fakeBundler = (bundle: string) => `
const requests = []

export default {
  async fetch(request) {
    if (new URL(request.url).pathname === '/__requests') return Response.json(requests)
    requests.push({ authorization: request.headers.get('authorization'), workflow: await request.json() })
    return Response.json({ bundle: ${JSON.stringify(bundle)}, packages: [] })
  },
}
`
