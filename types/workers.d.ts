// The parts of the Workers runtime that the auth, dispatch, and broker Workers use, as workerd
// provides them. Hand-written, as packages/storage/src/worker/cloudflare.ts is, so Node's types stay
// the only global lib.

declare module 'cloudflare:workers' {
  /** A Durable Object class. Its public methods are its RPC interface. */
  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: DurableObjectState
    protected readonly env: Env
    constructor(ctx: DurableObjectState, env: Env)
  }
  /** An object an RPC method returns by reference: its caller gets a stub that calls back here. */
  export abstract class RpcTarget {}
  /** The current request's `ctx.waitUntil`, for code its context isn't passed to. */
  export function waitUntil(promise: Promise<unknown>): void
}

/** A text module: wrangler.jsonc's `Text` rule imports these files as strings. */
declare module '*.txt' {
  const text: string
  export default text
}

interface DurableObjectState {
  waitUntil(promise: Promise<unknown>): void
  /** Take a WebSocket that stays open while the object hibernates, found again by its tags. */
  acceptWebSocket(socket: WorkerWebSocket, tags?: ReadonlyArray<string>): void
  getWebSockets(tag?: string): WorkerWebSocket[]
  /** The tags a WebSocket was accepted with. */
  getTags(socket: WorkerWebSocket): string[]
  setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void
}

/** A WebSocket a Durable Object holds, with what it keeps about it through hibernation. */
interface WorkerWebSocket extends WebSocket {
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}

declare const WebSocketPair: new () => { 0: WebSocket; 1: WorkerWebSocket }

/** An answer workerd gives to a message by itself, without waking the object. */
declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string)
}

interface DurableObjectId {
  toString(): string
}

/** A Durable Object's RPC stub: each method, awaited. */
type DurableObjectStub<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never
} & {
  /** The object's own `fetch`, the one way to hand it a WebSocket upgrade. */
  fetch(url: string, init?: RequestInit): Promise<Response>
}

interface DurableObjectNamespace<T> {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId, options?: { readonly locationHint?: string }): DurableObjectStub<T>
}

/** A service binding, or a user Worker from a dispatch namespace. */
interface Fetcher {
  fetch(request: Request): Promise<Response>
}

/** A Workers for Platforms dispatch namespace binding. */
interface DispatchNamespace {
  /**
   * Throws "Worker not found" when no user Worker has `name`. A Promise when the namespace is
   * reached over RPC, as the local stand-in tests use is.
   */
  get(
    name: string,
    args?: Record<string, unknown>,
    options?: {
      /** Parameters the namespace's outbound Worker reads from its `env`. */
      readonly outbound?: Record<string, unknown>
      readonly limits?: { readonly cpuMs?: number; readonly subRequests?: number }
    },
  ): Fetcher | Promise<Fetcher>
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

interface ScheduledController {
  /** When the cron trigger was due, in epoch milliseconds. */
  readonly scheduledTime: number
}

/** A rate limit binding: approximate, and counted apart in each Cloudflare location. */
interface RateLimit {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>
}
