/**
 * Which servers a shard's bot is in, by ID alone, in memory for as long as this host runs the shard.
 * The Gateway cache can't say: it evicts servers to fit its size.
 *
 * A new session's READY names them all. A resumed one names none, so its host also lists them from
 * Discord's REST API. Joins and leaves the shard hears count over that list, whichever came first:
 * a resume replays every one the shard missed.
 */
export interface ShardServerList {
  /** Take in a dispatch the shard received. */
  readonly hear: (event: string, data: unknown) => void
  /** Take in the bot's servers as Discord's REST API lists them, unless a READY named them. */
  readonly list: (servers: ReadonlyArray<string>) => void
  /** Whether it knows the bot's servers yet. */
  readonly known: () => boolean
  readonly has: (server: string) => boolean
}

export const createServerList = (): ShardServerList => {
  let listed: ReadonlySet<string> | undefined
  /** The servers the bot joined, true, or left, false, since the session began. */
  const heard = new Map<string, boolean>()
  return {
    hear: (event, data) => {
      if (event === 'READY') {
        const { guilds } = data as { readonly guilds: ReadonlyArray<{ readonly id: string }> }
        listed = new Set(guilds.map(({ id }) => id))
        heard.clear()
      } else if (event === 'GUILD_CREATE') {
        heard.set((data as { readonly id: string }).id, true)
      } else if (event === 'GUILD_DELETE') {
        const { id, unavailable } = data as { readonly id: string; readonly unavailable?: boolean }
        // Discord sets it while the server has an outage, which the bot stays in.
        if (unavailable === undefined) heard.set(id, false)
      }
    },
    list: (servers) => {
      listed ??= new Set(servers)
    },
    known: () => listed !== undefined,
    has: (server) => heard.get(server) ?? listed?.has(server) ?? false,
  }
}
