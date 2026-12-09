/** The parts of the Workers runtime the storage Worker uses, as workerd provides them. */

export interface D1PreparedStatement {
  bind(...values: ReadonlyArray<string | number | null>): D1PreparedStatement
  first<Row = Record<string, unknown>>(): Promise<Row | null>
  all<Row = Record<string, unknown>>(): Promise<{ results: Row[] }>
  run(): Promise<{ meta: { changes: number } }>
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement
  /** Runs the statements in one transaction. */
  batch<Row = Record<string, unknown>>(
    statements: ReadonlyArray<D1PreparedStatement>,
  ): Promise<Array<{ results: Row[]; meta: { changes: number } }>>
}

export interface SqlStorage {
  exec<Row extends Record<string, string | number | null>>(
    query: string,
    ...bindings: ReadonlyArray<string | number | null>
  ): { toArray(): Row[] }
}

export interface DurableObjectState {
  readonly storage: { readonly sql: SqlStorage }
  acceptWebSocket(socket: WebSocket, tags?: ReadonlyArray<string>): void
  getWebSockets(tag?: string): WebSocket[]
  setWebSocketAutoResponse(pair: unknown): void
}

export interface DurableObjectNamespace {
  idFromName(name: string): unknown
  get(id: unknown, options?: { readonly locationHint?: string }): { fetch: typeof fetch }
}

declare global {
  // workerd's globals, missing from Node's types.
  const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket }
  const WebSocketRequestResponsePair: new (request: string, response: string) => unknown
}
