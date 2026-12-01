import { ORIGIN } from '../site'

const WWW_HOST = `www.${new URL(ORIGIN).hostname}`

export function redirectFromWww(url: URL): Response | undefined {
  if (url.hostname === WWW_HOST)
    return Response.redirect(`${ORIGIN}${url.pathname}${url.search}`, 301)
}
