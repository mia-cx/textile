// Discord Activities a workflow publishes: their static files, where they are served, and the
// paths Textile answers below them. Workers-safe: bot hosts check files as they publish, and the
// dispatch Worker (apps/dispatch) serves them. See apps/docs/research/discord-activities.md.
import type { ActivityFile } from '@textile/storage'

/** The most files one Activity carries. */
export const ACTIVITY_FILES_LIMIT = 200
/**
 * The most bytes an Activity's files take together, decoded. They are stored with the revision. A
 * publish is one request of at most 4 MiB, in which they take a third more as base64, beside the
 * source and its lockfile.
 */
export const ACTIVITY_BYTES_LIMIT = 2 * 1024 * 1024
/** Discord opens an Activity at the root of its URL mapping, which serves this file. */
const ACTIVITY_INDEX = '/index.html'

/**
 * Below an Activity's root, every path under this one reaches its workflow's fetch handler,
 * signed in, and the rest serve its files. Discord's starter Activity calls its server here.
 */
export const ACTIVITY_API_PREFIX = '/api/'
/** Where the Activity's client trades its `authorize()` code for an access token. */
export const ACTIVITY_TOKEN_PATH = '/api/token'
/** The bot's secret that holds its application's OAuth2 client secret. */
export const ACTIVITY_CLIENT_SECRET = 'DISCORD_CLIENT_SECRET'
/**
 * The header that carries the Discord user ID Textile verified to an Activity's API request. It
 * is removed from every request a caller sends, so a handler can trust it when present.
 */
export const ACTIVITY_USER_HEADER = 'x-textile-discord-user-id'

const SNOWFLAKE = /^\d{17,20}$/
const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
/** One path segment of a file: no dot files, so no `.` or `..`, and nothing a URL would escape. */
const SEGMENT = /^[A-Za-z0-9_~@-][A-Za-z0-9._~@-]*$/

/**
 * Bot `botId`'s Activity of workflow `name` on `host`, as the Developer Portal's URL mapping takes
 * it: without a protocol.
 */
export const activityTarget = (host: string, botId: string, name: string) =>
  `${host}/${botId}/${name}`

/** The Activity a path on the Activity host names, `/<bot ID>/<name>/<path>`, and the path below it. */
export const activityOf = (pathname: string) => {
  const [, botId = '', name = '', ...rest] = pathname.split('/')
  if (!SNOWFLAKE.test(botId) || !WORKFLOW_NAME.test(name)) return undefined
  return { botId, name, path: `/${rest.join('/')}` }
}

/** What each file is served as, by extension; anything else is served as bytes. */
const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json',
  map: 'application/json',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
}

const contentTypeOf = (path: string) =>
  CONTENT_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream'

/** An Activity's files as a publish gives them: text as it is, anything else as base64. */
export type ActivityInput = Readonly<Record<string, string | { readonly base64: string }>>

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * `given` as the files a revision stores, or why it can't carry them: a path that isn't plain, a
 * file under the API's paths, no `index.html`, or too many files or bytes.
 */
export const activityFiles = (
  given: ActivityInput,
): { readonly files: ReadonlyArray<ActivityFile> } | { readonly refusal: string } => {
  const entries = Object.entries(given)
  if (entries.length > ACTIVITY_FILES_LIMIT) {
    return { refusal: `An Activity carries at most ${ACTIVITY_FILES_LIMIT} files.` }
  }
  const files: ActivityFile[] = []
  let bytes = 0
  for (const [given, content] of entries) {
    const path = `/${given.replace(/^\//, '')}`
    if (
      !path
        .slice(1)
        .split('/')
        .every((segment) => SEGMENT.test(segment))
    ) {
      return {
        refusal: `${given}: a file's path takes segments of letters, digits, and . _ ~ @ -, none starting with a dot.`,
      }
    }
    if (files.some((file) => file.path === path)) {
      return { refusal: `${given}: another file has the same path.` }
    }
    if (path.startsWith(ACTIVITY_API_PREFIX)) {
      return { refusal: `${given}: paths under ${ACTIVITY_API_PREFIX} reach the fetch handler.` }
    }
    if (typeof content !== 'string' && !BASE64.test(content.base64)) {
      return { refusal: `${given}: its base64 is not valid.` }
    }
    const data =
      typeof content === 'string' ? Buffer.from(content) : Buffer.from(content.base64, 'base64')
    bytes += data.length
    files.push({ path, contentType: contentTypeOf(path), base64: data.toString('base64') })
  }
  if (bytes > ACTIVITY_BYTES_LIMIT) {
    return {
      refusal: `An Activity's files take at most ${ACTIVITY_BYTES_LIMIT / 1024 / 1024} MiB.`,
    }
  }
  if (!files.some(({ path }) => path === ACTIVITY_INDEX)) {
    return { refusal: 'An Activity needs index.html, which Discord opens.' }
  }
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)) }
}
