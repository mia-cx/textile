/**
 * A bot's runs that take turns, one at a time in each queue, as a bot host's run queues order
 * them: central's scripts in one, its publish probes in another. A turn ends when its caller ends
 * it, or after `holdMs`, whichever comes first, so a caller that vanished never holds its queue.
 */
export const botTurns = () => {
  /** Each queue's last turn, which the next one waits for. */
  const tails = new Map<string, Promise<void>>()
  return {
    /** Wait for the turns before in `queue`, then hold it; the function ends the turn. */
    take: async (queue: string, holdMs: number): Promise<() => void> => {
      const before = tails.get(queue) ?? Promise.resolve()
      let end = () => {}
      const ended = new Promise<void>((resolve) => {
        end = resolve
      })
      const tail = before.then(() => ended)
      tails.set(queue, tail)
      void tail.then(() => {
        if (tails.get(queue) === tail) tails.delete(queue)
      })
      await before
      const expiry = setTimeout(end, holdMs)
      return () => {
        clearTimeout(expiry)
        end()
      }
    },
  }
}
