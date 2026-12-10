/**
 * A bot's route slots, held as leases. A lease ends when its request releases it, or at its
 * expiry, whichever comes first, so a request whose release never arrives, as when its caller
 * hangs up, still gives its slot back.
 */
export const routeSlots = (now: () => number = Date.now) => {
  /** Each lease's expiry, in epoch milliseconds. */
  const leases = new Map<string, number>()
  return {
    /** A lease on one slot for `ttlMs`, or undefined while `limit` leases are live. */
    admit: (limit: number, ttlMs: number): string | undefined => {
      const at = now()
      for (const [lease, expiry] of leases) if (expiry <= at) leases.delete(lease)
      if (leases.size >= limit) return undefined
      const lease = crypto.randomUUID()
      leases.set(lease, at + ttlMs)
      return lease
    },
    release: (lease: string) => {
      leases.delete(lease)
    },
  }
}
