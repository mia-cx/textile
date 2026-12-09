/**
 * The pages sign-in shows after Discord, to someone signing a third-party client in: the consent
 * page, and the two pages for someone who doesn't have access. Each is one server-rendered page laid
 * out like the site's reading pages (apps/web `.page`, as on /access), in its dark palette, type and
 * buttons. They load nothing from outside themselves: the font and the mark are data URIs, and the
 * styles are inline, allowed by hash.
 */
import { createHash } from 'node:crypto'
import { GEIST_UNICODE_RANGE, GEIST_WOFF2 } from './font.ts'
import { MARK_PNG } from './mark.ts'

const STYLES = `
@font-face{font-family:"Geist Variable";font-style:normal;font-weight:100 900;font-display:block;src:url(${GEIST_WOFF2}) format("woff2-variations");unicode-range:${GEIST_UNICODE_RANGE}}
:root{color-scheme:dark;--paper:#07060c;--ink:#f4f2fa;--text:#d9d6e4;--accent:#7a45f0;--focus:#b9a2ff}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;padding:1.25rem clamp(1.25rem,5vw,3rem) 3rem;background:var(--paper);color:var(--text);font:1.0625rem/1.6 "Geist Variable",ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
header{display:flex;align-items:center;gap:.625rem;color:var(--ink);font-size:1.25rem;font-weight:600;letter-spacing:-.02em}
main{max-width:48rem;padding-top:clamp(3rem,8vw,7rem)}
h1{margin:0;color:var(--ink);font-size:clamp(2.5rem,1.6rem + 3.4vw,4.5rem);font-weight:600;letter-spacing:-.035em;line-height:1.05;text-wrap:balance;overflow-wrap:anywhere}
p{max-width:40rem;margin:1.5rem 0 0;font-size:clamp(1.1875rem,1rem + .5vw,1.5rem);line-height:1.45;text-wrap:pretty;overflow-wrap:anywhere}
strong{color:var(--ink);font-weight:550}
code{color:var(--ink);font:.9em ui-monospace,"SF Mono",Menlo,Consolas,monospace}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:2.5rem}
.button{display:inline-flex;align-items:center;justify-content:center;max-width:100%;text-align:center;overflow-wrap:anywhere;min-height:3.25rem;padding:.75rem 1.625rem;border:1px solid transparent;border-radius:999px;font:inherit;font-weight:550;line-height:1.2;text-decoration:none;cursor:pointer;transition:background-color 150ms ease-out,border-color 150ms ease-out,box-shadow 150ms ease-out}
.button:focus-visible{outline:2px solid var(--focus);outline-offset:4px}
.primary{color:#fff;background-color:var(--accent);background-image:linear-gradient(180deg,rgb(255 255 255/.12),transparent);box-shadow:inset 0 1px 0 rgb(255 255 255/.18),0 8px 28px -10px color-mix(in srgb,var(--accent) 70%,transparent)}
.primary:hover{background-color:color-mix(in srgb,var(--accent) 90%,black);box-shadow:inset 0 1px 0 rgb(255 255 255/.18),0 10px 34px -8px color-mix(in srgb,var(--accent) 90%,transparent)}
.secondary{color:var(--ink);background:transparent;border-color:color-mix(in srgb,var(--ink) 34%,transparent)}
.secondary:hover{border-color:var(--ink);background:color-mix(in srgb,var(--ink) 6%,transparent)}
`

/** The hash a page's CSP allows its inline styles by, as `style-src 'sha256-…'` takes it. */
export const STYLE_HASH = createHash('sha256').update(STYLES).digest('base64')

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** A page: the mark, `title` as its heading, one paragraph, and its actions. Takes escaped HTML. */
const page = (title: string, paragraph: string, actions: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>${title}</title><style>${STYLES}</style><body><header><img src="${MARK_PNG}" alt="" width="32" height="32">textile</header><main><h1>${title}</h1><p>${paragraph}</p>${actions}</main></body></html>`

/** The page's links: the next step, when there is one, then the way back to the client. */
const links = (
  primary: { label: string; href: string } | undefined,
  client: string,
  back: string,
) =>
  `<div class="actions">${primary === undefined ? '' : `<a class="button primary" href="${escapeHtml(primary.href)}">${primary.label}</a>`}<a class="button ${primary === undefined ? 'primary' : 'secondary'}" href="${escapeHtml(back)}">Back to ${escapeHtml(client)}</a></div>`

/** What every page knows about the sign-in: the client's registered name and the Discord name. */
interface SignIn {
  readonly client: string
  /** The person's Discord name, when Discord gave one. */
  readonly user: string | undefined
}
const signedIn = (user: string | undefined) =>
  user === undefined
    ? "You're signed in with Discord."
    : `You're signed in as <strong>${escapeHtml(user)}</strong>.`

/**
 * Asks to connect a third-party client. `origin` is where the code goes, which is what really
 * identifies the client; its name is only what it registered itself as. `grant` is the sealed
 * pending grant the answer carries back.
 */
export const consentPage = (sign: SignIn & { origin: string; grant: string }) => {
  const client = escapeHtml(sign.client)
  return page(
    `Connect ${client} to Textile?`,
    `${signedIn(sign.user)} Connecting lets <strong>${client}</strong>, at <code>${escapeHtml(sign.origin)}</code>, use Textile for you with the bot token it supplies.`,
    `<form class="actions" method="post" action="/authorize"><input type="hidden" name="grant" value="${escapeHtml(sign.grant)}"><button class="button primary" name="decision" value="allow">Connect</button><button class="button secondary" name="decision" value="deny">Cancel</button></form>`,
  )
}

/**
 * For someone without access whom this sign-in put on the waitlist, in the Textile Discord server
 * at `server`. `back` returns `access_denied` to the client.
 */
export const waitlistPage = (sign: SignIn & { server: string; back: string }) =>
  page(
    "You're on the waitlist",
    `${sign.user === undefined ? "You've joined the Textile Discord server." : `You've joined the Textile Discord server as <strong>${escapeHtml(sign.user)}</strong>.`} Access opens in rounds, by invitation, and each round is announced there.`,
    links({ label: 'Open the Discord server', href: sign.server }, sign.client, sign.back),
  )

/**
 * For someone without access whose waitlist join this sign-in couldn't confirm: Discord refused or
 * didn't answer, so they may well be on it from before, or not in the server at all, where a server
 * link wouldn't open. Connecting again retries the join. `back` returns `access_denied` to the client.
 */
export const unconfirmedPage = (sign: SignIn & { back: string }) =>
  page(
    "You don't have access yet",
    `${signedIn(sign.user)} Textile couldn't confirm your place on the waitlist just now. Go back and connect ${escapeHtml(sign.client)} again in a moment to try once more.`,
    links(undefined, sign.client, sign.back),
  )

/**
 * For someone without access where there is no waitlist to join: no community server is set up.
 * `back` returns `access_denied` to the client.
 */
export const noAccessPage = (sign: SignIn & { back: string }) =>
  page(
    "You don't have access yet",
    `${signedIn(sign.user)} Textile is invite&#8209;only for now.`,
    links(undefined, sign.client, sign.back),
  )
