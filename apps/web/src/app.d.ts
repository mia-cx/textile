// See https://svelte.dev/docs/kit/types#app.d.ts
/// <reference types="@webgpu/types" />
import type { Session } from '$lib/server/session'

declare global {
  namespace App {
    interface Locals {
      /** Who the session cookie names, if anyone (see `$lib/server/session.ts`). */
      session?: Session
      /** The Worker's bindings, which `hooks.server.ts` takes from the platform once for every route. */
      env: Env
    }
    interface Platform {
      env: Env
    }
  }

  /** The Worker's bindings: wrangler.jsonc's vars and assets, and its secrets. */
  interface Env {
    /** The static assets: the app's client files and the docs build under /docs. */
    ASSETS: { fetch(request: Request | URL | string): Promise<Response> }
    /** The auth server's origin, the OAuth issuer people sign in with. */
    AUTH_URL?: string
    /**
     * The auth server, which requests to `AUTH_URL` go through: the auth Worker's service binding on Cloudflare, or
     * central inside the cluster when self-hosted.
     */
    AUTH?: { fetch(input: string, init?: RequestInit): Promise<Response> }
    /**
     * A Cloudflare Access service token, where Access guards the auth server's hostname, as on staging. Requests to
     * the auth server carry it when both halves are set.
     */
    ACCESS_CLIENT_ID?: string
    ACCESS_CLIENT_SECRET?: string
    /** `on` where the auth server is central too and serves the dashboard's API, which `/dashboard` shows. */
    DASHBOARD?: string
    /** Base64 of 32 random bytes: the AES-256-GCM key for the sign-in cookies. */
    SESSION_KEY?: string
  }
}
