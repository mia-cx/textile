import { request as httpRequest } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { storageServer } from '@textile/storage/testing'
import { Redacted } from 'effect'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  answerConsent,
  beginLogin,
  community,
  discordOAuth,
  finishLogin,
  grantOf,
  loginConfig,
  returnFromDiscord,
} from '../../../packages/login/test/fake-discord.ts'
import { bundle, plain } from './workerd.ts'

/**
 * The auth Worker in workerd when a browser goes away mid-sign-in: workerd then drops the
 * request's pending work, which other requests in the isolate may be waiting on.
 */
const ORIGIN = 'https://staging.textile.test'
const LEAVER = '234567890123456789'
const NEXT = '345678901234567890'

const oauth = discordOAuth()
oauth.state.scope = 'identify guilds.join'
let mf: Miniflare
let server: Awaited<ReturnType<typeof storageServer>>

/** The answer being held back, if any. */
let held:
  | { readonly part: string; readonly reach: () => void; readonly answer: Promise<void> }
  | undefined
/** Hold back the answer to the next request whose URL contains `part`. */
const hold = (part: string) => {
  const reached = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  held = { part, reach: reached.resolve, answer: answer.promise }
  return { reached: reached.promise, answer: answer.resolve }
}
const passing = async (request: { readonly url: string }) => {
  if (held === undefined || !request.url.includes(held.part)) return
  held.reach()
  await held.answer
}

const authServer = {
  fetch: async (request: Request) => {
    const response = await mf.dispatchFetch(request.url, {
      ...(await plain(request)),
      redirect: 'manual',
    })
    return new Response(response.body, response)
  },
}

/** A browser that goes away once the Worker's request reaches `holding`, which then answers. */
const leavingAt = (holding: ReturnType<typeof hold>) => ({
  fetch: async (request: Request) => {
    const { pathname, search } = new URL(request.url)
    const sent = httpRequest(new URL(pathname + search, await mf.ready), {
      method: request.method,
      headers: Object.fromEntries(request.headers),
    })
    sent.on('error', () => {})
    sent.end(await request.text())
    await holding.reached
    // workerd takes a plain close for a client that finished sending, so only a reset ends the
    // request, as Cloudflare does when a browser disconnects.
    sent.socket?.resetAndDestroy()
    await delay(200)
    holding.answer()
    return new Response()
  },
})

beforeAll(async () => {
  const [bundled, started] = await Promise.all([bundle('auth'), storageServer()])
  server = started
  mf = new Miniflare(
    convertV4MiniflareOptions({
      ...bundled,
      bindings: {
        PUBLIC_BASE_URL: ORIGIN,
        DISCORD_OAUTH_CLIENT_ID: loginConfig.clientId,
        DISCORD_OAUTH_CLIENT_SECRET: Redacted.value(loginConfig.clientSecret),
        OAUTH_ENCRYPTION_KEY: Redacted.value(loginConfig.encryptionKey),
        DISCORD_OAUTH_ALLOWED_USER_IDS: `${LEAVER},${NEXT}`,
        DISCORD_COMMUNITY_GUILD_ID: community.guildId,
        DISCORD_COMMUNITY_BOT_TOKEN: Redacted.value(community.botToken),
        DISCORD_COMMUNITY_WAITLIST_ROLE_ID: community.waitlistRoleId,
        STORAGE_SECRET: server.connection.secret,
      },
      serviceBindings: {
        STORAGE: async (request: Request) => {
          await passing(request)
          const { pathname } = new URL(request.url)
          return fetch(new URL(pathname, server.connection.url), await plain(request))
        },
      },
      outboundService: async (request: Request) => {
        await passing(request)
        return oauth.fetch(request.url, await plain(request))
      },
    }),
  )
  await mf.ready
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await server?.close()
})

// First, while the isolate has no storage connection yet.
it('connects the next client after a browser went away while the Worker connected to storage', async () => {
  const leaver = await beginLogin(authServer, ORIGIN)
  const { response } = await returnFromDiscord(authServer, leaver)
  const grant = grantOf(await response.text())
  await answerConsent(leavingAt(hold('storage.internal')), leaver, grant, 'allow')

  const { destination } = await finishLogin(authServer, await beginLogin(authServer, ORIGIN))
  expect(destination.searchParams.has('code')).toBe(true)
})

it('adds the next person to the waitlist after a browser went away mid-join', async () => {
  oauth.members.clear()
  const leaver = await beginLogin(authServer, ORIGIN)
  await returnFromDiscord(leavingAt(hold('/members/')), leaver)

  oauth.state.userId = NEXT
  await finishLogin(authServer, await beginLogin(authServer, ORIGIN))
  expect(oauth.members.get(NEXT)).toEqual(new Set([community.waitlistRoleId]))
})
