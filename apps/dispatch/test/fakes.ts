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
 * binding in an upload's metadata binds the pool database its ID names, and an assets binding the
 * static files its upload session sent, served by `Assets`. `GET /__uploads` lists
 * what was uploaded, `GET /__deleted` what was deleted, and `GET /__databases` every database
 * created and each creation asked for. `PUT /__backdate?ms=` moves every upload so far that far
 * into the past, as the namespace's listing dates it, and `PUT /__fail-deletes?prefix=` fails
 * every deletion of a script named with that prefix, until it is set empty. `PUT
 * /__fail-uploads?reason=` fails every upload with that reason, until it is set empty. A script's
 * tags are replaced by `PUT …/scripts/<name>/tags`.
 */
export const fakeCloudflare = `
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers'

const scripts = new Map()
/** The name of each script deleted, in order. */
const deleted = []
const UPLOAD = /^\\/client\\/v4\\/accounts\\/[^/]+\\/workers\\/dispatch\\/namespaces\\/[^/]+\\/scripts\\/([^/]+)$/
const ASSETS_SESSION = /^\\/client\\/v4\\/accounts\\/[^/]+\\/workers\\/dispatch\\/namespaces\\/[^/]+\\/scripts\\/([^/]+)\\/assets-upload-session$/
const ASSETS_UPLOAD = /^\\/client\\/v4\\/accounts\\/[^/]+\\/workers\\/assets\\/upload$/
/** Static assets: each upload session's manifest by its token, and every file by its hash. */
const sessions = new Map()
const files = new Map()

/** Cloudflare's static assets upload: a session per manifest, then the files it asks for. */
const assets = async (request, url) => {
  const session = url.pathname.match(ASSETS_SESSION)
  if (session !== null) {
    if (request.headers.get('authorization') !== 'Bearer ${NAMESPACE_TOKEN}') return failed(403, 'Authentication error')
    const { manifest } = await request.json()
    const jwt = 'upload-' + crypto.randomUUID()
    sessions.set(jwt, manifest)
    const missing = Object.values(manifest).map(({ hash }) => hash).filter((hash) => !files.has(hash))
    return ok({ jwt, buckets: missing.length === 0 ? [] : [missing] })
  }
  const jwt = (request.headers.get('authorization') ?? '').replace('Bearer ', '')
  if (!sessions.has(jwt) || url.searchParams.get('base64') !== 'true') return failed(401, 'Bad upload token')
  for (const [hash, value] of await request.formData()) {
    files.set(hash, { base64: await value.text(), type: value.type })
  }
  const complete = 'complete-' + jwt
  sessions.set(complete, sessions.get(jwt))
  return Response.json({ success: true, errors: [], result: { jwt: complete } }, { status: 201 })
}
/**
 * How long each upload takes, which \`PUT /__delay?ms=\` sets, each deletion, \`?delete=\`, and how
 * long an uploaded Worker takes to reach the namespace, \`?arrival=\`, as Cloudflare's can.
 */
let uploadMs = 0
let deleteMs = 0
let arrivalMs = 0
/** Deleting a script whose name starts with this fails, as \`PUT /__fail-deletes?prefix=\` sets. */
let failingPrefix = null
/** Why every upload fails, as \`PUT /__fail-uploads?reason=\` sets. */
let uploadFailure = null
const TAGS = /^\\/client\\/v4\\/accounts\\/[^/]+\\/workers\\/dispatch\\/namespaces\\/[^/]+\\/scripts\\/([^/]+)\\/tags$/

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
    if (ASSETS_SESSION.test(url.pathname) || ASSETS_UPLOAD.test(url.pathname)) return assets(request, url)
    if (url.pathname === '/__delay') {
      uploadMs = Number(url.searchParams.get('ms') ?? uploadMs)
      deleteMs = Number(url.searchParams.get('delete') ?? deleteMs)
      arrivalMs = Number(url.searchParams.get('arrival') ?? arrivalMs)
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/__deleted') return Response.json(deleted)
    if (url.pathname === '/__fail-deletes') {
      failingPrefix = url.searchParams.get('prefix') || null
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/__fail-uploads') {
      uploadFailure = url.searchParams.get('reason') || null
      return new Response(null, { status: 204 })
    }
    const tagged = url.pathname.match(TAGS)
    if (tagged !== null && request.method === 'PUT') {
      if (request.headers.get('authorization') !== 'Bearer ${NAMESPACE_TOKEN}') return failed(403, 'Authentication error')
      const script = scripts.get(tagged[1])
      if (script === undefined) return failed(404, 'Worker not found')
      script.metadata = { ...script.metadata, tags: await request.json() }
      return ok(script.metadata.tags)
    }
    if (url.pathname === '/__backdate') {
      const ms = Number(url.searchParams.get('ms'))
      for (const script of scripts.values()) script.uploadedAt -= ms
      return new Response(null, { status: 204 })
    }
    // The namespace's scripts, all of them or filtered by one tag, as \`?tags=<tag>:yes\` or \`:no\`:
    // listed in the flat shape the namespace answers with, or deleted.
    if (url.pathname.endsWith('/scripts')) {
      const filter = url.searchParams.get('tags')
      const [tag, wanted] = (filter ?? '').split(':')
      const matching = [...scripts.values()].filter(
        ({ metadata }) => filter === null || (metadata.tags ?? []).includes(tag) === (wanted === 'yes'),
      )
      if (request.method === 'DELETE') {
        for (const { name } of matching) {
          scripts.delete(name)
          deleted.push(name)
        }
        return Response.json({ success: true, errors: [], result: null })
      }
      const result = matching
        .map(({ name, metadata, uploadedAt }) => {
          const at = new Date(uploadedAt).toISOString()
          return { id: name, tags: metadata.tags ?? [], created_on: at, modified_on: at }
        })
      return Response.json({ success: true, errors: [], result })
    }
    const match = url.pathname.match(UPLOAD)
    if (match !== null && request.method === 'DELETE') {
      await new Promise((resolve) => setTimeout(resolve, deleteMs))
      if (failingPrefix !== null && match[1].startsWith(failingPrefix)) return failed(500, 'Internal error')
      scripts.delete(match[1])
      deleted.push(match[1])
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
    if (uploadFailure !== null) return failed(400, uploadFailure)
    // An upload names its static assets by the completion token of their upload.
    const manifest = metadata.assets === undefined ? undefined : sessions.get(metadata.assets.jwt)
    if (metadata.assets !== undefined && manifest === undefined) return failed(400, 'Unknown assets token')
    scripts.set(match[1], {
      name: match[1],
      metadata,
      modules,
      manifest,
      uploadedAt: Date.now(),
      arrivesAt: Date.now() + arrivalMs,
    })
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

/**
 * A user Worker's ASSETS binding: its manifest's file at the request's path, a directory's
 * index.html, or else index.html, as single-page-application handling serves. As auto-trailing-slash
 * handling does, a directory asked for without its slash redirects to it, and a page of its own
 * asked for with one redirects to it without.
 */
export class Assets extends WorkerEntrypoint {
  fetch(request) {
    const { manifest } = scripts.get(this.ctx.props.script)
    let { pathname, search } = new URL(request.url)
    if (!pathname.endsWith('/') && manifest[pathname + '/index.html'] !== undefined) {
      return new Response(null, { status: 307, headers: { location: pathname + '/' + search } })
    }
    // A page of its own, \`guide.html\`, is served at \`/guide\`, and \`/guide/\` redirects there.
    const page = pathname.replace(/\\/$/, '')
    if (pathname !== '/' && manifest[page + '.html'] !== undefined) {
      if (pathname.endsWith('/')) {
        return new Response(null, { status: 307, headers: { location: page + search } })
      }
      pathname = page + '.html'
    }
    const entry = manifest[pathname.endsWith('/') ? pathname + 'index.html' : pathname] ?? manifest['/index.html']
    const { base64, type } = files.get(entry.hash)
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    return new Response(request.method === 'HEAD' ? null : bytes, { headers: { 'content-type': type } })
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
    if (script === undefined || Date.now() < script.arrivesAt) throw new Error('Worker not found: ' + name)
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
        script.metadata.bindings.flatMap(({ type, name, id }) =>
          type === 'd1' ? [[name, this.env[id]]]
          : type === 'assets' ? [[name, this.ctx.exports.Assets({ props: { script: script.name } })]]
          : [],
        ),
      ),
      globalOutbound: this.ctx.exports.Outbound({ props: { isolate } }),
    }))
    return new UserWorker(worker.getEntrypoint())
  }
}
`

/**
 * Discord's REST API, as the broker's outbound service. It answers the bot's user, message
 * creation, and an Activity's OAuth2 code exchange and token check, and
 * `GET https://calls.test/` lists every request it received. After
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
    // An Activity's sign-in: code \`code-<user ID>\` trades for token \`access-<user ID>\`.
    if (url.pathname === '/api/v10/oauth2/token') {
      const code = new URLSearchParams(body).get('code') ?? ''
      if (!code.startsWith('code-')) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      return Response.json({
        access_token: 'access-' + code.slice(5),
        token_type: 'Bearer',
        expires_in: 604800,
        refresh_token: 'refresh-token-value',
        scope: 'identify',
      })
    }
    // A token's authorization: \`access-<user ID>\` is this application's, \`foreign-<user ID>\` another's,
    // and \`limited\` meets Discord's rate limit.
    if (url.pathname === '/api/v10/oauth2/@me') {
      if (request.headers.get('authorization') === 'Bearer limited') {
        return Response.json(
          { message: 'You are being rate limited.', retry_after: 2.5, global: false },
          { status: 429, headers: { 'retry-after': '3' } },
        )
      }
      const [, kind, userId] = (request.headers.get('authorization') ?? '').match(/^Bearer (access|foreign)-(\\d+)$/) ?? []
      if (userId === undefined) return Response.json({ code: 0, message: '401: Unauthorized' }, { status: 401 })
      return Response.json({
        application: { id: kind === 'access' ? '${bot.id}' : '999999999999999999' },
        scopes: ['identify'],
        expires: new Date(Date.now() + 604800000).toISOString(),
        user: { id: userId, username: 'player', discriminator: '0', avatar: null },
      })
    }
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
