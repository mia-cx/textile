/**
 * Preview tokens for writes to a bot's database, as `discord_database_query` issues them: each
 * stands for one exact write, by the digest of its SQL and parameters, works once, and expires.
 * Kept in memory, like the bot's other state here, since a token outlives no agent turn: an
 * eviction or a deploy forgets them, and the agent previews again.
 */
export const previewTokens = (now: () => number = Date.now) => {
  const tokens = new Map<string, { readonly binding: string; readonly expiresAt: number }>()
  return {
    /** A token for the write `binding` names, valid for `ttlMs`. */
    issue: (binding: string, ttlMs: number) => {
      const at = now()
      for (const [token, { expiresAt }] of tokens) if (expiresAt <= at) tokens.delete(token)
      const token = crypto.randomUUID()
      const expiresAt = at + ttlMs
      tokens.set(token, { binding, expiresAt })
      return { token, expiresAt }
    },
    /** Spend `token`: undefined when it was live and issued for `binding`, or else why not. */
    redeem: (token: string, binding: string): string | undefined => {
      const issued = tokens.get(token)
      tokens.delete(token)
      if (issued === undefined || issued.expiresAt <= now()) {
        return 'The preview token is unknown, already used, or expired. Call discord_database_query again without it for a new one.'
      }
      if (issued.binding !== binding) {
        return 'The preview token was issued for a different statement or parameters. Run exactly the write you previewed, or preview this one.'
      }
      return undefined
    },
  }
}
