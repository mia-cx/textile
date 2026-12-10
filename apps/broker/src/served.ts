/**
 * The secret values a `Bot` object served to each run, by run ID, until the run's record is
 * redacted of them. A secret rotated or deleted while the run went on is still redacted, since the
 * record is redacted of what the run read, not only of what storage holds now. An entry the
 * record never asks for, as when the dispatch Worker stopped first, ends at its expiry.
 */
export const servedValues = (now: () => number = Date.now) => {
  const runs = new Map<string, { readonly values: string[]; expiresAt: number }>()
  const purge = (at: number) => {
    for (const [runId, run] of runs) if (run.expiresAt <= at) runs.delete(runId)
  }
  return {
    /** Run `runId`'s values, which serving adds to, kept for `ttlMs` from now. */
    of: (runId: string, ttlMs: number): string[] => {
      const at = now()
      purge(at)
      const run = runs.get(runId) ?? { values: [], expiresAt: 0 }
      run.expiresAt = at + ttlMs
      runs.set(runId, run)
      return run.values
    },
    /** Run `runId`'s values, forgotten as they are handed over. */
    take: (runId: string): ReadonlyArray<string> => {
      purge(now())
      const values = runs.get(runId)?.values ?? []
      runs.delete(runId)
      return values
    },
  }
}
