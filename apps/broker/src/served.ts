/**
 * What a `Bot` object served each run, by run ID, until the dispatch Worker takes it after the run:
 * the secret values a run read, which its record is redacted of, so a secret rotated or deleted
 * while the run went on is still redacted; or the calls a script was refused, which its agent is
 * told. An entry nobody takes, as when the dispatch Worker stopped first, ends at its expiry.
 */
export const servedValues = <A = string>(now: () => number = Date.now) => {
  const runs = new Map<string, { readonly values: A[]; expiresAt: number }>()
  const purge = (at: number) => {
    for (const [runId, run] of runs) if (run.expiresAt <= at) runs.delete(runId)
  }
  return {
    /** Run `runId`'s values, which serving adds to, kept for `ttlMs` from now. */
    of: (runId: string, ttlMs: number): A[] => {
      const at = now()
      purge(at)
      const run = runs.get(runId) ?? { values: [], expiresAt: 0 }
      run.expiresAt = at + ttlMs
      runs.set(runId, run)
      return run.values
    },
    /** Run `runId`'s values, forgotten as they are handed over. */
    take: (runId: string): ReadonlyArray<A> => {
      purge(now())
      const values = runs.get(runId)?.values ?? []
      runs.delete(runId)
      return values
    },
  }
}
