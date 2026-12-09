import { stop } from 'esbuild'

/** How esbuild reports that its service process exited, a call it had in flight included. */
const SERVICE_GONE = /^The service (is no longer running|was stopped)/

/** Counts the services this process replaced, so calls that failed together replace one once. */
let replaced = 0

/**
 * Run an esbuild call, starting esbuild's service afresh once if it died, as when the OS kills it.
 * esbuild keeps a dead service until `stop`, so without this every later compile in the process
 * fails the same way. A source error leaves the service alone.
 */
export const compiling = async <A>(call: () => Promise<A>): Promise<A> => {
  const before = replaced
  try {
    return await call()
  } catch (error) {
    if (!(error instanceof Error) || !SERVICE_GONE.test(error.message)) throw error
    // Another call that failed with this one may already have started the next service.
    if (replaced === before) {
      replaced += 1
      await stop()
    }
    return call()
  }
}
