/** Formatting the dashboard shares between its pages. Times render on the server, so they say UTC. */

const WHEN = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
})

/** An instant as the dashboard shows it, such as "Dec 11, 16:05 UTC". */
export const when = (iso: string) => `${WHEN.format(new Date(iso))} UTC`

const SECOND_MS = 1000

/** How long a run took, from its two instants: "84 ms" under a second, "2.4 s" above. */
export const took = (from: string, to: string) => {
  const ms = Date.parse(to) - Date.parse(from)
  return ms < SECOND_MS ? `${ms} ms` : `${(ms / SECOND_MS).toFixed(1)} s`
}

/** Who published something: "you", or their Discord user ID. */
export const by = (publisher: string, viewer: string) => (publisher === viewer ? 'you' : publisher)

/** What a page says to someone whose role on the bot only lets them look. */
export const VIEW_ONLY =
  'You can look at this bot but not change it: its Discord team gives you the Read-only role.'
