import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it, vi } from 'vitest'
import { createLeases, LEASE_TTL_MS } from '../src/leases.ts'
import { manualClock } from '../src/testing.ts'

it('holds nothing when storage grants a lease too late to rely on', async () => {
  const storage = await inMemoryStorage()
  const clock = manualClock()
  const leases = createLeases(
    {
      ...storage,
      // Storage answers after the lease would already have to be given up.
      claimLease: async (...args) => {
        clock.stall(LEASE_TTL_MS)
        return storage.claimLease(...args)
      },
    },
    clock,
    vi.fn(),
  )

  expect(await leases.claim('bot:345678901234567890')).toBe(false)
  expect(leases.holds('bot:345678901234567890')).toBe(false)
  await storage.close()
})

it('lets a lease it could not release expire, rather than renewing it for nobody', async () => {
  const storage = await inMemoryStorage()
  const clock = manualClock()
  const leases = createLeases(
    {
      ...storage,
      releaseLease: () => Promise.reject(new Error('Connection terminated unexpectedly')),
    },
    clock,
    vi.fn(),
  )
  expect(await leases.claim('shard:345678901234567890:0')).toBe(true)
  await expect(leases.release('shard:345678901234567890:0')).rejects.toThrow()

  // Renewals go on for this process's other leases, but not this one.
  await leases.claim('host:bot-host-0')
  for (let renewal = 0; renewal < 4; renewal += 1) {
    clock.stall(LEASE_TTL_MS / 3)
    await leases.checkIn([])
  }
  expect(
    await storage.claimLease('shard:345678901234567890:0', 'another', clock.date(), 1),
  ).toEqual(expect.objectContaining({ holder: 'another' }))
  await storage.close()
})

it('keeps one hold of a lease while extending it, and starts another once it is given up', async () => {
  const storage = await inMemoryStorage()
  const leases = createLeases(storage, manualClock(), vi.fn())
  const name = 'shard:345678901234567890:0'

  expect(await leases.claim(name)).toBe(true)
  const first = leases.hold(name)
  expect(await leases.claim(name)).toBe(true)
  await leases.checkIn([])
  expect(leases.hold(name)).toBe(first)

  await leases.release(name)
  expect(leases.hold(name)).toBeUndefined()
  expect(await leases.claim(name)).toBe(true)
  expect(leases.hold(name)).not.toBe(first)
  await storage.close()
})

/** Storage whose first `claimLease` waits until the returned function lets it through. */
const heldClaim = (storage: Awaited<ReturnType<typeof inMemoryStorage>>) => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered = 0
  return {
    storage: {
      ...storage,
      claimLease: async (...args: Parameters<typeof storage.claimLease>) => {
        entered += 1
        if (entered === 1) await gate
        return storage.claimLease(...args)
      },
    },
    release: () => release(),
    /** How many claims reached storage. */
    entered: () => entered,
  }
}

it('holds nothing from a claim that answers after it closed, and releases what that claim took', async () => {
  const memory = await inMemoryStorage()
  const clock = manualClock()
  const { storage, release } = heldClaim(memory)
  const leases = createLeases(storage, clock, vi.fn())
  const name = 'bot:345678901234567890'

  const claimed = leases.claim(name)
  const closed = leases.close()
  release()
  expect(await claimed).toBe(false)
  await closed
  expect(await memory.claimLease(name, 'next-host', clock.date(), 1)).toEqual(
    expect.objectContaining({ holder: 'next-host' }),
  )
  await memory.close()
})

it('has a newer claim wait for an older one, and extend the hold it got', async () => {
  const memory = await inMemoryStorage()
  const clock = manualClock()
  const { storage, release, entered } = heldClaim(memory)
  const onLost = vi.fn()
  const leases = createLeases(storage, clock, onLost)
  const name = 'bot:345678901234567890'

  const start = clock.date()
  const older = leases.claim(name)
  clock.stall(LEASE_TTL_MS / 3)
  const newer = leases.claim(name)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(entered()).toBe(1)
  release()
  expect(await older).toBe(true)
  const hold = leases.hold(name)
  expect(await newer).toBe(true)
  expect(leases.hold(name)).toBe(hold)
  // Past the older claim's reliable window, inside the newer one's.
  clock.advance(LEASE_TTL_MS / 2)
  await leases.checkIn([])
  expect(leases.holds(name)).toBe(true)
  expect(onLost).not.toHaveBeenCalled()
  // Storage agrees, so no other host takes it after the older claim's expiry and before the
  // newer one's.
  const between = start + LEASE_TTL_MS + 1
  expect(await memory.claimLease(name, 'next-host', between, 1)).toEqual(
    expect.objectContaining({ holder: leases.holder }),
  )
  await leases.close()
  await memory.close()
})
