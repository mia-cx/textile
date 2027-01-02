/**
 * How much Textile is used, as totals alone: recorded once a day, and shown to one person, the owner
 * of Textile's own Discord application. Nothing here stores, answers, or logs who or what was counted.
 */
import { ownerOf } from '@textile/discord-api/managers'
import type { Storage } from '@textile/storage'
import { json, notFound } from './dashboard.ts'

/** How many recorded days the page shows. */
const DAYS_SHOWN = 90
/** How long Discord's word on who owns the application is trusted. */
const OWNER_FRESH_MS = 5 * 60 * 1000
const DISCORD_TIMEOUT_MS = 10_000

/** The owner of the application `botToken` is for, asking Discord again once its answer is old. */
const ownerReader = (botToken: string) => {
  let known: { readonly id: string; readonly until: number } | undefined
  return async () => {
    if (known !== undefined && Date.now() < known.until) return known.id
    const response = await fetch('https://discord.com/api/v10/applications/@me', {
      headers: { authorization: `Bot ${botToken}` },
      signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
    })
    const id = response.ok ? ownerOf(await response.json()) : undefined
    if (id === undefined) throw new Error(`Discord named no owner (${response.status})`)
    known = { id, until: Date.now() + OWNER_FRESH_MS }
    return id
  }
}

export interface Usage {
  /** The totals now and by day, for the owner; anyone else gets what a missing page does. */
  readonly serve: (userId: string) => Promise<Response>
  /** Record the day that ended last before `now`, once. A failure is logged, never thrown. */
  readonly record: (now: Date) => Promise<void>
}

export const createUsage = ({
  storage,
  botToken,
  waitlistEntries,
  log,
}: {
  readonly storage: () => Promise<Pick<Storage, 'recordUsage' | 'usageNow' | 'usageDays'>>
  /** The bot token of Textile's own Discord application. Empty where there is none, so no owner. */
  readonly botToken: string
  /** How many rows the waitlist has, where there is one. */
  readonly waitlistEntries?: () => Promise<number>
  readonly log: (message: string) => void
}): Usage => {
  const owner = ownerReader(botToken)
  return {
    serve: async (userId) => {
      if (!botToken) return notFound()
      let ownerId: string
      try {
        ownerId = await owner()
      } catch (error) {
        log(`Discord didn't say who owns Textile's application: ${String(error)}`)
        return json(503, { error: 'discord_unavailable' })
      }
      if (userId !== ownerId) return notFound()
      const stored = await storage()
      const [now, entries, days] = await Promise.all([
        stored.usageNow(new Date()),
        waitlistEntries?.(),
        stored.usageDays(DAYS_SHOWN),
      ])
      return json(200, { now: { ...now, waitlistEntries: entries }, days })
    },
    record: async (now) => {
      try {
        await (await storage()).recordUsage(now, (await waitlistEntries?.()) ?? null)
      } catch (error) {
        log(`Yesterday's usage totals were not recorded: ${String(error)}`)
      }
    },
  }
}
