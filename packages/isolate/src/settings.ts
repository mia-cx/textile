/**
 * The rules of per-server settings, wherever someone changes one: what a feature may declare, how
 * a value is read, and which roles a member may choose. `defineSettings` runs them inside the
 * isolate for the feature's slash command, with this module bundled into `textile`
 * (runtime/textile.js), and central runs them for the panels on the site. So nothing here may
 * depend on where it runs.
 */

export const SETTING_TYPES = ['string', 'integer', 'boolean', 'user', 'channel', 'role'] as const
export type SettingType = (typeof SETTING_TYPES)[number]

type Item = string | number | boolean
/** A setting's value: one item, or a list of them. Role, channel, and user settings hold IDs. */
export type SettingValue = Item | ReadonlyArray<Item>
/** A server's settings for one feature, as stored: only those someone set. */
export type StoredSettings = Readonly<Record<string, unknown>>

export interface Setting {
  readonly type: SettingType
  readonly description: string
  readonly list: boolean
  /** Absent when none was declared, or one of another type. */
  readonly default?: SettingValue
  /** The characters a string or a typed list takes. */
  readonly maxLength?: number
}

/** A feature as `defineSettings` declares it, and as its workflow's KV keeps it for the panels. */
export interface Feature {
  readonly name: string
  readonly description: string
  readonly settings: Readonly<Record<string, Setting>>
}

/** The KV key a workflow's features are kept under, as a JSON array of `Feature`. */
export const FEATURES_KEY = 'textile:settings'
/** The KV key of one server's settings for feature `name`. */
export const settingsKey = (name: string, guildId: string) => `settings:${name}:${guildId}`

/**
 * Discord's caps: a select picks at most 25 items, and a message holds 40 components, so the
 * heading and three for each list leave room for 13 lists.
 */
export const PICK_LIMIT = 25
const PICKERS_LIMIT = 13
/** Discord's limits on a command: a name's characters, a description's length, a subcommand's options. */
const NAME = /^[-_a-z0-9]{1,32}$/
const DESCRIPTION_LIMIT = 100
const OPTIONS_LIMIT = 25
/** Discord's cap on a text option's `max_length`, and the lengths a setting takes unless it says. */
const TEXT_LIMIT_MAX = 6000
const TEXT_LIMIT = { string: 100, list: 1000 }
/** How much of a typed item an error quotes back. */
const QUOTE_LIMIT = 40
const ADMINISTRATOR = 1n << 3n
const MANAGE_ROLES = 1n << 28n

/** An ID as people type it: bare, or as the mention `mark` starts. */
const idIn = (mark: RegExp) => (text: string) =>
  new RegExp(`^(?:<${mark.source}(\\d{17,20})>|(\\d{17,20}))$`).exec(text)?.slice(1).find(Boolean)

/** How each type reads one item written as text, or undefined when it can't. */
const ITEM: { readonly [type in SettingType]: (text: string) => Item | undefined } = {
  role: idIn(/@&/),
  channel: idIn(/#/),
  user: idIn(/@!?/),
  integer: (text) => (/^-?\d+$/.test(text) && Number.isSafeInteger(+text) ? +text : undefined),
  boolean: (text) => (/^(?:true|false)$/i.test(text) ? text.toLowerCase() === 'true' : undefined),
  string: (text) => text,
}

const isItem = (type: SettingType, value: unknown) => {
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'integer') return Number.isSafeInteger(value)
  return typeof value === 'string'
}

/**
 * Whether `value`, which a workflow's code can store as anything, is one `setting` can hold: a
 * value stored before the setting changed type isn't.
 */
export const holds = (
  { type, list }: Pick<Setting, 'type' | 'list'>,
  value: unknown,
): value is SettingValue =>
  list ? Array.isArray(value) && value.every((item) => isItem(type, item)) : isItem(type, value)

/** Whether a setting is a list of roles, channels, or users, which people pick instead of type. */
export const isPicked = ({ type, list }: Pick<Setting, 'type' | 'list'>) =>
  list && (type === 'role' || type === 'channel' || type === 'user')
/** Whether a setting is typed as text, which caps its length. */
export const isText = (setting: Pick<Setting, 'type' | 'list'>) =>
  !isPicked(setting) && (setting.list || setting.type === 'string')
export const textLimit = ({ list, maxLength }: Setting) =>
  maxLength ?? (list ? TEXT_LIMIT.list : TEXT_LIMIT.string)

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

const nameOf = (what: string, name: unknown) => {
  if (typeof name === 'string' && NAME.test(name)) return name
  throw new TypeError(
    `${what} "${name}" takes 1 to 32 lowercase letters, digits, dashes, and underscores.`,
  )
}

const descriptionOf = (what: string, description: unknown) => {
  if (
    typeof description === 'string' &&
    description !== '' &&
    description.length <= DESCRIPTION_LIMIT
  )
    return description
  throw new TypeError(`${what} needs a description of 1 to ${DESCRIPTION_LIMIT} characters.`)
}

const settingOf = (key: string, declared: unknown): Setting => {
  nameOf('A setting name', key)
  const { type: named, list: listed, default: fallback, description, maxLength } = record(declared)
  const type = SETTING_TYPES.find((known) => known === named)
  if (type === undefined) {
    throw new TypeError(`Setting "${key}" has type ${named}; use ${SETTING_TYPES.join(', ')}.`)
  }
  const setting = {
    type,
    description: descriptionOf(`Setting "${key}"`, description),
    list: listed === true,
  }
  const withDefault = holds(setting, fallback) ? { ...setting, default: fallback } : setting
  if (maxLength === undefined) return withDefault
  if (
    !isText(setting) ||
    typeof maxLength !== 'number' ||
    !Number.isInteger(maxLength) ||
    maxLength < 1 ||
    maxLength > TEXT_LIMIT_MAX
  ) {
    throw new TypeError(
      `Setting "${key}" takes a maxLength of 1 to ${TEXT_LIMIT_MAX} only as a string or a typed list.`,
    )
  }
  return { ...withDefault, maxLength }
}

/** The feature `declared` describes. Throws a TypeError that says what is wrong with it. */
export const featureOf = (declared: unknown): Feature => {
  const { name: named, description, settings } = record(declared)
  const name = nameOf('A settings command name', named)
  const said = descriptionOf(`/${name}`, description)
  const entries = Object.entries(record(settings))
  if (entries.length === 0 || entries.length > OPTIONS_LIMIT) {
    throw new TypeError(`/${name} declares 1 to ${OPTIONS_LIMIT} settings.`)
  }
  const checked = entries.map(([key, setting]) => [key, settingOf(key, setting)] as const)
  if (checked.filter(([, setting]) => isPicked(setting)).length > PICKERS_LIMIT) {
    throw new TypeError(
      `/${name} declares more than ${PICKERS_LIMIT} lists of roles, channels, or users, which one message can't hold.`,
    )
  }
  return { name, description: said, settings: Object.fromEntries(checked) }
}

/**
 * The features in what a workflow keeps under `FEATURES_KEY`, as JSON text. Its code can store
 * anything there, so what describes no feature is left out.
 */
export const featuresIn = (kept: string): ReadonlyArray<Feature> =>
  [JSON.parse(kept) as unknown].flat().flatMap((declared) => {
    try {
      return [featureOf(declared)]
    } catch {
      return []
    }
  })

/** A server's stored settings for one feature, as JSON text, or none when they are no object. */
export const storedIn = (kept: string | undefined): StoredSettings | undefined =>
  kept === undefined ? undefined : record(JSON.parse(kept))

/** A role of a server, as Discord's API gives it. */
export interface ServerRole {
  readonly id: string
  readonly position: number
  readonly managed: boolean
  readonly permissions: string
}

/** A server's roles, and where the member choosing among them stands. */
export interface Standing {
  readonly guildId: string
  readonly ownerId: string
  readonly roles: ReadonlyArray<ServerRole>
  readonly memberId: string
  readonly memberRoleIds: ReadonlyArray<string>
}

/** Who is changing a server's settings, and from where. */
export interface Chooser {
  /** Read from Discord as it is now, and only once a role is chosen. */
  readonly standing: () => Promise<Standing>
  /**
   * Whether the member can see channel `id` in the server. Left out inside Discord, which offers no
   * other channels.
   */
  readonly hasChannel?: (id: string) => boolean
  /** How a refusal names a role or channel. */
  readonly show: (type: 'role' | 'channel', id: string) => string
}

/** Discord's role order: by position, and between two at the same one, the older is higher. */
const isBelow = (role: ServerRole, other: ServerRole) =>
  role.position === other.position
    ? BigInt(role.id) > BigInt(other.id)
    : role.position < other.position

/**
 * Why the member can't hand out the roles `ids`, or undefined when they can. The bot grants a
 * configured role with its own permissions, so the member choosing it must be able to grant it
 * themselves: the owner, or a member with Manage Roles server-wide choosing a role below their
 * highest. No one can choose @everyone or a role an integration manages.
 */
export const roleRefusal = (
  ids: ReadonlyArray<string>,
  { guildId, ownerId, roles, memberId, memberRoleIds }: Standing,
  show: Chooser['show'],
) => {
  const owner = memberId === ownerId
  const own = roles.filter(({ id }) => id === guildId || memberRoleIds.includes(id))
  // Server-wide, never a channel's overwrites, since roles are granted server-wide.
  const granted = own.reduce((all, { permissions }) => all | BigInt(permissions), 0n)
  if (!owner && (granted & (ADMINISTRATOR | MANAGE_ROLES)) === 0n) {
    return 'You need Manage Roles to choose roles.'
  }
  for (const id of ids) {
    const role = roles.find((one) => one.id === id)
    if (role === undefined || id === guildId) return `${show('role', id)} can't be given out.`
    if (role.managed)
      return `${show('role', id)} belongs to an integration, so no one can give it out.`
    if (!owner && !own.some((held) => isBelow(role, held))) {
      return `${show('role', id)} isn't below your highest role, so you can't give it out.`
    }
  }
  return undefined
}

const quote = (text: string) =>
  `\`${text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT)}…` : text}\``

type Read = { readonly value: SettingValue } | { readonly error: string }

/** Every item of a list read, once each, or the first that can't be. */
const readItems = (key: string, type: SettingType, texts: ReadonlyArray<string>): Read => {
  const items = new Set<Item>()
  for (const text of texts) {
    const item = ITEM[type](text)
    if (item === undefined) return unreadable(key, type, text)
    items.add(item)
  }
  return { value: [...items] }
}

const unreadable = (key: string, type: SettingType, text: string) => ({
  error: `Couldn't read ${quote(text)} as ${type === 'integer' ? 'an' : 'a'} ${type} for ${key}.`,
})

/**
 * The value `asked` gives setting `key`: an item, or text that reads as one; for a list people
 * type, its text; for one they pick, its IDs.
 */
const read = (key: string, setting: Setting, asked: unknown): Read => {
  const { type, list } = setting
  if (isPicked(setting)) {
    const ids = [asked].flat().map(String)
    return ids.length > PICK_LIMIT
      ? { error: `${key} takes at most ${PICK_LIMIT} ${type}s.` }
      : readItems(key, type, ids)
  }
  const text = String(asked)
  if (isText(setting) && text.length > textLimit(setting)) {
    return { error: `${key} takes at most ${textLimit(setting)} characters.` }
  }
  if (!list) {
    const item = ITEM[type](text)
    return item === undefined ? unreadable(key, type, text) : { value: item }
  }
  return readItems(key, type, text.split(type === 'string' ? /\s*,\s*/ : /[\s,]+/).filter(Boolean))
}

/**
 * What `asked` of `feature` changes, by setting name, or the first reason one can't be. A setting
 * asked to be null is reset. `apply` makes the changes to a server's stored settings, which are
 * best read after this, since asking Discord takes a while.
 */
export const changesTo = async (
  { settings }: Feature,
  asked: Readonly<Record<string, unknown>>,
  { standing, hasChannel, show }: Chooser,
): Promise<
  | { readonly apply: (stored: StoredSettings | undefined) => StoredSettings }
  | { readonly error: string }
> => {
  const changes: Record<string, SettingValue | undefined> = {}
  const roles: string[] = []
  for (const [key, value] of Object.entries(asked)) {
    const setting = Object.hasOwn(settings, key) ? settings[key] : undefined
    // A list picked for a setting that is no longer picked comes from a select shown before it changed.
    if (setting === undefined || (Array.isArray(value) && !isPicked(setting))) {
      return { error: 'That setting no longer exists.' }
    }
    if (value === null) {
      changes[key] = undefined
      continue
    }
    const answer = read(key, setting, value)
    if ('error' in answer) return answer
    changes[key] = answer.value
    const ids = [answer.value].flat().map(String)
    if (setting.type === 'role') roles.push(...ids)
    const elsewhere =
      setting.type === 'channel' && hasChannel !== undefined
        ? ids.find((id) => !hasChannel(id))
        : undefined
    if (elsewhere !== undefined) {
      return { error: `${show('channel', elsewhere)} isn't in this server, or you can't see it.` }
    }
  }
  const error = roles.length === 0 ? undefined : roleRefusal(roles, await standing(), show)
  if (error !== undefined) return { error }
  return {
    apply: (stored) =>
      Object.fromEntries(
        Object.entries({ ...stored, ...changes }).filter(([, value]) => value !== undefined),
      ),
  }
}
