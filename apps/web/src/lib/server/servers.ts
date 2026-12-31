import { type Cookies, error } from '@sveltejs/kit'
import { call, UNAVAILABLE } from '#lib/server/dashboard.ts'
import type { Setting, SettingValue } from '#lib/settings.ts'

/** A Discord server the signed-in person manages, with a bot in it that has settings. */
export interface Server {
  readonly id: string
  readonly name: string
  readonly iconUrl: string | null
}

/** One feature of a bot, as it is set in a server. */
export interface Feature {
  readonly workflow: string
  readonly name: string
  readonly description: string
  readonly settings: ReadonlyArray<Setting>
  /** What is set, without defaults; null where the feature is off. */
  readonly values: Readonly<Record<string, SettingValue>> | null
}

export interface Role {
  readonly id: string
  readonly name: string
  /** Whether the person could give it out themselves, so may choose it. */
  readonly choosable: boolean
}

/** The server's channels under one category, which is a channel too and comes first, or under none. */
export interface ChannelGroup {
  readonly category: string | null
  readonly channels: ReadonlyArray<{ readonly id: string; readonly name: string }>
}

/** `servers/<server>`: one server, the bots in it with their features, and what there is to pick from. */
export interface ServerAnswer {
  readonly server: Server
  readonly bots: ReadonlyArray<{
    readonly id: string
    readonly name: string | null
    readonly avatarUrl: string
    readonly features: ReadonlyArray<Feature>
  }>
  readonly roles: ReadonlyArray<Role>
  readonly channels: ReadonlyArray<ChannelGroup>
  /** A bot in the server may be missing, because it couldn't be asked. */
  readonly incomplete: boolean
}

/** `servers`: the servers the person can configure. */
export interface ServersAnswer {
  readonly servers: ReadonlyArray<Server>
  /** A server may be missing, because a bot couldn't be asked whether it's there. */
  readonly incomplete: boolean
}

const FORBIDDEN = 403

/**
 * The servers the signed-in person can configure, or null when they signed in before Textile asked Discord for their
 * servers: signing in again through `/login?servers` is what lists them.
 */
export async function serversOf(
  locals: App.Locals,
  cookies: Cookies,
): Promise<ServersAnswer | null> {
  const response = await call(locals, cookies, 'servers', {})
  if (response.status === FORBIDDEN) return null
  if (!response.ok) error(502, UNAVAILABLE)
  return (await response.json()) as ServersAnswer
}
