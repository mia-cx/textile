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
:root{color-scheme:dark;--paper:#07060c;--ink:#f4f2fa;--text:#d9d6e4;--muted:#9f9bb0;--sunken:#0b0a12;--rule:#221f2e;--rule-strong:#3a3549;--refused:#ff8091;--accent:#7a45f0;--focus:#b9a2ff}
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
fieldset{max-width:40rem;min-width:0;margin:2.5rem 0 0;padding:0;border:0}
legend,.add>label{display:block;padding:0;color:var(--ink);font-weight:550}
.bot{display:flex;align-items:center;gap:.875rem;min-height:3.25rem;padding:.5rem 0;border-bottom:1px solid var(--rule);color:var(--ink);cursor:pointer}
.bot bdi{min-width:0;overflow-wrap:anywhere}
.bot code{margin-left:auto;color:var(--muted)}
.bot input{flex:none;width:1.25rem;height:1.25rem;margin:0;accent-color:var(--accent);cursor:inherit}
.add{max-width:40rem;margin-top:2.5rem}
.field{display:flex;gap:.75rem;margin-top:.625rem}
.field input{flex:1;min-width:0;min-height:3.25rem;padding:0 1rem;border:1px solid var(--rule-strong);border-radius:.75rem;background:var(--sunken);color:var(--ink);font:inherit}
.field .button{flex:none}
.field input[aria-invalid]{border-color:var(--refused)}
.bot input:focus-visible,.field input:focus-visible,.hint a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.hint{min-height:4.5em;margin-top:.625rem;color:var(--muted);font-size:1rem;line-height:1.5}
.hint a{color:var(--focus)}
.refused{color:var(--refused)}
@media(max-width:30rem){.hint{min-height:7.5em}}
.add+.actions{margin-top:1.5rem}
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

/** The person's bots on the consent page, and why the one they last tried to add was refused. */
interface Choices {
  readonly offered: ReadonlyArray<{ readonly id: string; readonly name: string | null }>
  readonly picked: ReadonlyArray<string>
  readonly refused?: string | undefined
}

/**
 * The bots to tick, and a field to add one by its token. A refusal takes the place of the field's
 * hint, in room kept for it, so nothing below moves. The token is never shown again. `Add bot` is
 * the form's first button, so it's what Enter in the field presses, never Connect.
 */
const choose = ({ offered, picked, refused }: Choices) => {
  const rows = offered.map(
    ({ id, name }) =>
      `<label class="bot"><input type="checkbox" name="bot" value="${escapeHtml(id)}"${picked.includes(id) ? ' checked' : ''}><bdi>${escapeHtml(name ?? 'Unnamed bot')}</bdi><code>${escapeHtml(id)}</code></label>`,
  )
  const list =
    rows.length === 0
      ? ''
      : `<fieldset><legend>Bots it can act as</legend>${rows.join('')}</fieldset>`
  const hint =
    refused === undefined
      ? `<p class="hint" id="token-hint">Copy it from the bot’s page in the <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">Discord Developer Portal</a>.</p>`
      : `<p class="hint refused" id="token-hint" role="alert">${escapeHtml(refused)}</p>`
  return `${list}<div class="add"><label for="token">${rows.length === 0 ? 'Your bot’s token' : 'Another bot’s token'}</label><div class="field"><input id="token" name="token" type="password" autocomplete="off" spellcheck="false" aria-describedby="token-hint"${refused === undefined ? '' : ' aria-invalid="true" autofocus'}><button class="button secondary" name="decision" value="add">Add bot</button></div>${hint}</div>`
}

/**
 * Asks to connect a third-party client. `origin` is where the code goes, which is what really
 * identifies the client; its name is only what it registered itself as. `grant` is the sealed
 * pending grant the answer carries back. With `bots`, the person picks which of theirs it may act
 * as; without, it acts only as bots whose tokens it holds.
 */
export const consentPage = (
  sign: SignIn & { origin: string; grant: string; bots?: Choices | undefined },
) => {
  const client = escapeHtml(sign.client)
  return page(
    `Connect ${client} to Textile?`,
    `${signedIn(sign.user)} Connecting lets <strong>${client}</strong>, at <code>${escapeHtml(sign.origin)}</code>, use Textile for you ${sign.bots === undefined ? 'with the bot token it supplies' : 'as the bots you choose'}.`,
    `<form method="post" action="/authorize"><input type="hidden" name="grant" value="${escapeHtml(sign.grant)}">${sign.bots === undefined ? '' : choose(sign.bots)}<div class="actions"><button class="button primary" name="decision" value="allow">Connect</button><button class="button secondary" name="decision" value="deny">Cancel</button></div></form>`,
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
