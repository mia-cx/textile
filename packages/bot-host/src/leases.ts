import { randomUUID } from 'node:crypto'
import type { CheckIn, Renewal, ShardState, Storage } from '@textile/storage'
import type { Clock } from './clock.ts'

/** How long a lease lasts without renewal: a dead host's work moves after at most this long. */
export const LEASE_TTL_MS = 15_000
/**
 * A holder stops relying on a lease this long before it expires, so another host that claims it
 * on a clock running up to this far ahead still never overlaps.
 */
const SKEW_MARGIN_MS = 5_000

/** This process's leases, which keep each piece of work on one process at a time. */
export interface Leases {
  /** This process, as lease holder. */
  readonly holder: string
  /** Claim `name`, or extend it if this process holds it. Resolves whether it holds it now. */
  readonly claim: (name: string) => Promise<boolean>
  /** Whether this process holds `name` and renewed it recently enough to rely on. */
  readonly holds: (name: string) => boolean
  /**
   * This process's current hold of `name`, from the claim that took it until it is lost or
   * released; `undefined` while it holds none. A later claim that takes it again is a new hold,
   * and only writes fenced with the current hold land.
   */
  readonly hold: (name: string) => string | undefined
  /**
   * The hold this process last had of `name`, held still or lost here, until it releases it. A
   * write under a hold lost here lands only while no claim has taken the lease since.
   */
  readonly lastHold: (name: string) => string | undefined
  /** The names of the leases this process holds. */
  readonly names: () => ReadonlyArray<string>
  /**
   * Check in with storage: extend every lease this process holds, any it lost going to `onLost`,
   * and resolve what else a pass reads, with the live leases that start with any of `prefixes`.
   */
  readonly checkIn: (prefixes: ReadonlyArray<string>) => Promise<Omit<CheckIn, 'renewed'>>
  /** Extend every lease this process holds, as `checkIn` does, and read nothing. */
  readonly renew: () => Promise<void>
  readonly release: (name: string) => Promise<void>
  /**
   * Take `name` for `ms` if nobody holds it, this process included. Resolves 0 once taken, or the
   * milliseconds until the current holder's turn ends. Never renewed or released.
   */
  readonly take: (name: string, ms: number) => Promise<number>
  /** The names of live leases starting with `prefix`, whoever holds them. */
  readonly live: (prefix: string) => Promise<ReadonlyArray<string>>
  /** Give up every lease this process holds. */
  readonly close: () => Promise<void>
}

/**
 * `onLost` hears each lease this process can no longer rely on: another process took it, or it
 * could not be renewed in time. It is called before the lease expires for anyone else. Leases
 * last `ttlMs` without renewal. Each renewal of a shard's lease carries the shard's `stateOf`.
 */
export const createLeases = (
  storage: Storage,
  clock: Clock,
  onLost: (name: string) => void,
  ttlMs = LEASE_TTL_MS,
  stateOf: (name: string) => ShardState | undefined = () => undefined,
): Leases => {
  const holder = randomUUID()
  /** Held leases, each with the time until which it may be relied on, and its hold. */
  const held = new Map<string, { until: number; readonly hold: string }>()
  /** The hold this process last had of each lease it has not released. */
  const last = new Map<string, string>()
  let turns = 0
  let cancelLapse = () => {}
  let closed = false
  /** Claims still waiting on storage, which `close` waits out before releasing. */
  const claiming = new Set<Promise<unknown>>()

  // Wake when the first held lease lapses, so a hung renewal still gives the lease up in time.
  const lapse = () => {
    cancelLapse()
    const now = clock.date()
    for (const [name, { until }] of held) {
      if (until > now) continue
      held.delete(name)
      onLost(name)
    }
    if (held.size === 0) return
    const next = Math.min(...[...held.values()].map(({ until }) => until))
    cancelLapse = clock.schedule(lapse, next - now)
  }
  const reliableUntil = (since: number) => since + ttlMs - SKEW_MARGIN_MS
  /**
   * Each lease's latest claim. A claim waits for the one before it, so it names the hold that one
   * got and storage keeps it; two at once could each get a hold, and the one answered last win.
   */
  const pending = new Map<string, Promise<boolean>>()
  const take = async (name: string) => {
    if (closed) return false
    const since = clock.date()
    const claim = storage.claimLease(name, holder, since, ttlMs, held.get(name)?.hold)
    claiming.add(claim)
    const lease = await claim.finally(() => claiming.delete(claim))
    // Closed meanwhile: `close` releases what this claim took, so it holds nothing.
    if (closed || lease.holder !== holder) return false
    // Extending a lease this process still holds keeps the same hold. Storage never pulls a
    // holder's expiry back, so a claim that started earlier and answered later never shortens
    // a newer one's; its hold is the one storage gave last.
    held.set(name, {
      until: Math.max(held.get(name)?.until ?? 0, reliableUntil(since)),
      hold: lease.hold,
    })
    last.set(name, lease.hold)
    // An answer slow enough to outlast the reliable window holds nothing.
    lapse()
    return held.has(name)
  }
  /** Extend every held lease with `ask`, and resolve its answer. */
  const extend = async <Answer extends Pick<CheckIn, 'renewed'>>(
    ask: (renewals: ReadonlyArray<Renewal>, since: number) => Promise<Answer>,
  ) => {
    const since = clock.date()
    const before = [...held]
    // Only these: a lease whose release failed must expire, not stay renewed with nobody on it.
    const renewals = before.map(([lease, { hold }]) => ({ lease, hold, state: stateOf(lease) }))
    const answer = await ask(renewals, since)
    const renewed = new Set(answer.renewed)
    for (const [name, lease] of before) {
      // Claimed again or released while renewing: that answer is newer than this one.
      if (held.get(name) !== lease) continue
      if (renewed.has(name)) {
        // A renewal that started later may have answered first.
        lease.until = Math.max(lease.until, reliableUntil(since))
      } else {
        held.delete(name)
        onLost(name)
      }
    }
    lapse()
    return answer
  }

  return {
    holder,
    claim: (name) => {
      const before = pending.get(name)
      const claim =
        before === undefined ? take(name) : before.catch(() => false).then(() => take(name))
      pending.set(name, claim)
      claim
        .finally(() => {
          if (pending.get(name) === claim) pending.delete(name)
        })
        .catch(() => {})
      return claim
    },
    holds: (name) => (held.get(name)?.until ?? 0) > clock.date(),
    hold: (name) => held.get(name)?.hold,
    lastHold: (name) => last.get(name),
    names: () => [...held.keys()],
    checkIn: (prefixes) =>
      extend((fences, since) => storage.checkIn(fences, since, ttlMs, prefixes)),
    renew: async () => {
      await extend(async (fences, since) => ({
        renewed: await storage.renewLeases(fences, since, ttlMs),
      }))
    },
    release: async (name) => {
      const hold = held.get(name)?.hold
      held.delete(name)
      last.delete(name)
      lapse()
      if (hold !== undefined) await storage.releaseLease({ lease: name, hold })
    },
    take: async (name, ms) => {
      turns += 1
      const turn = `${holder}#${turns}`
      const now = clock.date()
      const lease = await storage.claimLease(name, turn, now, ms)
      return lease.holder === turn ? 0 : Math.max(lease.expiresAt - now, 0)
    },
    live: (prefix) => storage.liveLeases(prefix, clock.date()),
    close: async () => {
      closed = true
      cancelLapse()
      held.clear()
      last.clear()
      // A claim answered after the release would write its lease back.
      await Promise.allSettled(claiming)
      await storage.releaseLeases(holder)
    },
  }
}
