import { invalidateAll } from '$app/navigation'

const POLL_MS = 3000
const WAIT_MS = 60_000

/** Read the page's data again every few seconds while `waiting` holds, for up to a minute. */
export const pollWhile = (waiting: () => boolean) => {
  const polling = $derived(waiting())
  $effect(() => {
    if (!polling) return
    const poll = setInterval(() => invalidateAll(), POLL_MS)
    const stop = setTimeout(() => clearInterval(poll), WAIT_MS)
    return () => {
      clearInterval(poll)
      clearTimeout(stop)
    }
  })
}
