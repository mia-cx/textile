/**
 * How the storage client and the storage Worker talk: `POST /rpc` with `{ method, args }`, answered
 * with `{ result }` or, failing, `{ error }`. Dates travel as `{ "$date": milliseconds }`.
 */
export const encode = (value: unknown): string =>
  JSON.stringify(value, function (this: Record<string, unknown>, key, encoded) {
    const original = this[key]
    return original instanceof Date ? { $date: original.getTime() } : encoded
  })

export const decode = (text: string): unknown =>
  JSON.parse(text, (_key, value: unknown) =>
    typeof value === 'object' &&
    value !== null &&
    '$date' in value &&
    typeof value.$date === 'number' &&
    Object.keys(value).length === 1
      ? new Date(value.$date)
      : value,
  )

export interface Call {
  readonly method: string
  readonly args: ReadonlyArray<unknown>
}

/** The Worker's paths. Every request carries `Authorization: Bearer <STORAGE_SECRET>`. */
export const RPC_PATH = '/rpc'
/**
 * A WebSocket that hears every voice opt-out change, and every bot change (`BotChange`), as JSON
 * text. Send `ping` to hear `pong`.
 */
export const FEED_PATH = '/feed'
/** The feed without bot changes, for bot hosts from before it carried them. */
export const OPT_OUTS_PATH = '/opt-outs'
