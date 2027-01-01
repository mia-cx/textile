// What Textile gives a workflow as `import { … } from 'textile'`. Written by `textile types`.

declare module 'textile' {
  import type {
    Client,
    Interaction,
    RESTPostAPIChatInputApplicationCommandsJSONBody,
  } from 'discord.js'

  /** The workflow's own key-value store, for small state that lasts between runs. */
  export const kv: {
    /** The value stored under `key`, or undefined. */
    get<Value = unknown>(key: string): Promise<Value | undefined>
    /** Store `value`, anything JSON can hold. */
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
  }

  /** The secrets textile.toml declares, by name. `textile types` fills it in. */
  export interface DeclaredSecrets {}

  /** The bot's secrets that the workflow declares. */
  export const secrets: {
    /** The value of secret `name`. Throws when it isn't set. */
    get(name: keyof DeclaredSecrets): Promise<string>
  }

  /** The run a scheduled handler is called in. */
  export interface ScheduledRun {
    /** The schedule's ID, as `schedule` resolved it. */
    readonly id: string
    /** When the run was due, which is earlier than now when the bot was offline. */
    readonly scheduledAt: Date
  }

  /**
   * Call `handler`, a top-level export of the workflow's entry file, in a later run. `when` is a
   * duration (milliseconds, or text like '90s', '10m', '2h', '7d'), a Date, or a five-field cron
   * expression in UTC, which repeats. The payload is plain data, as JSON keeps it. Resolves the
   * schedule's ID.
   */
  export function schedule(
    when: number | string | Date,
    handler: (payload: null, run: ScheduledRun) => unknown,
  ): Promise<string>
  export function schedule<Payload>(
    when: number | string | Date,
    handler: (payload: Payload, run: ScheduledRun) => unknown,
    payload: Payload,
  ): Promise<string>

  /** Cancel the schedule `id`. Resolves whether it was still pending. */
  export function unschedule(id: string): Promise<boolean>

  /** What became of an event handed to a connected agent. */
  export type AgentDelivery = 'taken' | 'refused' | 'offline' | 'unconfirmed'

  /** The agents people keep running on their own computer. */
  export const agents: {
    /** Let people talk to agent `name` through this bot, by direct message or mention. */
    connect(client: Client, name: string): void
    /** Hand `event`, plain data, to the program connected as `name`. */
    deliver(name: string, event: object): Promise<AgentDelivery>
  }

  /** What each type of setting holds. Role, channel, and user settings hold IDs. */
  interface SettingTypes {
    string: string
    integer: number
    boolean: boolean
    role: string
    channel: string
    user: string
  }

  /** One setting `defineSettings` declares. */
  export type Setting = {
    [Type in keyof SettingTypes]: {
      readonly type: Type
      readonly description: string
      /** The most characters a string or a typed list takes. */
      readonly maxLength?: number
    } & (
      | { readonly list?: false; readonly default?: SettingTypes[Type] }
      | { readonly list: true; readonly default?: ReadonlyArray<SettingTypes[Type]> }
    )
  }[keyof SettingTypes]

  /** What `get` returns for one setting: a list, or a value that is there when it has a default. */
  type SettingValue<Declared extends Setting> = Declared extends { readonly list: true }
    ? ReadonlyArray<SettingTypes[Declared['type']]>
    : Declared extends { readonly default: unknown }
      ? SettingTypes[Declared['type']]
      : SettingTypes[Declared['type']] | undefined

  /** A feature's per-server settings. */
  export interface Settings<Declared extends Readonly<Record<string, Setting>>> {
    /** The slash command people change the settings with, for the Client's `commands`. */
    readonly command: RESTPostAPIChatInputApplicationCommandsJSONBody
    /** Answer the command and its selects. Resolves false for any other interaction. */
    handle(interaction: Interaction): Promise<boolean>
    /** The server's settings, or undefined until someone there runs `set`. */
    get(
      guildId: string,
    ): Promise<{ readonly [Key in keyof Declared]: SettingValue<Declared[Key]> } | undefined>
  }

  /** Declare a feature's per-server settings, which people change with its slash command. */
  export function defineSettings<
    const Declared extends Readonly<Record<string, Setting>>,
  >(feature: {
    readonly name: string
    readonly description: string
    readonly settings: Declared
  }): Settings<Declared>

  type D1Value = string | number | boolean | null | ArrayBuffer | ArrayBufferView
  type D1Row = Record<string, unknown>

  export interface D1Result<Row = D1Row> {
    readonly success: true
    readonly results: Row[]
    readonly meta: {
      readonly duration: number
      readonly changes: number
      readonly last_row_id: number
      readonly rows_read: number
      readonly rows_written: number
    }
  }

  export interface D1PreparedStatement {
    /** Fill in the statement's `?` placeholders, in order. */
    bind(...values: ReadonlyArray<D1Value>): D1PreparedStatement
    /** The first row, or null when there is none. */
    first<Row = D1Row>(): Promise<Row | null>
    /** One column of the first row. */
    first<Value = unknown>(column: string): Promise<Value | null>
    all<Row = D1Row>(): Promise<D1Result<Row>>
    run<Row = D1Row>(): Promise<D1Result<Row>>
    /** Every row as a list of its values. */
    raw<Row = unknown[]>(): Promise<Row[]>
  }

  export interface D1Session {
    prepare(sql: string): D1PreparedStatement
    /** Run the statements as one transaction, which commits whole or not at all. */
    batch<Row = D1Row>(statements: ReadonlyArray<D1PreparedStatement>): Promise<D1Result<Row>[]>
  }

  /** The bot's D1 database, for workflows whose `database` is true in textile.toml. */
  export const db: D1Session & {
    /** Run plain SQL, which may hold several statements. */
    exec(sql: string): Promise<{ readonly count: number; readonly duration: number }>
    withSession(constraint?: string): D1Session & { getBookmark(): string | null }
  }
}
