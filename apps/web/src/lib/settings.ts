/**
 * How a server's page edits a bot's settings: what each setting's control holds, and what a sent form asks to change.
 * Every control holds a list of text, as a form sends it, so one comparison covers them all.
 */

/** A setting as its feature declares it. Role, channel, and user settings hold IDs. */
export interface Setting {
  readonly name: string
  readonly type: 'string' | 'integer' | 'boolean' | 'user' | 'channel' | 'role'
  readonly description: string
  readonly list: boolean
  readonly default?: SettingValue
  readonly maxLength?: number
}

export type SettingValue = string | number | boolean | ReadonlyArray<string | number | boolean>

/**
 * How a setting is edited: a checkbox, one role or channel from a select, several from a picker, user IDs typed as
 * text, or any other text.
 */
export type Kind = 'check' | 'one' | 'many' | 'ids' | 'text'

/** A setting's control as the page showed it, which the form carries so that only what changed is asked for. */
export interface Shown {
  readonly name: string
  readonly kind: Kind
  readonly held: ReadonlyArray<string>
}

/** Roles or channels to pick from, under a heading or none. */
export interface OptionGroup {
  readonly label: string | null
  readonly options: ReadonlyArray<{
    readonly id: string
    readonly name: string
    /** The person may not choose it; one already chosen can still be taken away. */
    readonly disabled: boolean
  }>
}

/**
 * `groups` with every ID in `held` they lack, as a role deleted since or a channel the person can't see, so that a form
 * sent for another setting keeps it.
 */
export const withHeld = (
  groups: ReadonlyArray<OptionGroup>,
  held: ReadonlyArray<string>,
  type: 'role' | 'channel',
): ReadonlyArray<OptionGroup> => {
  const known = new Set(groups.flatMap(({ options }) => options.map(({ id }) => id)))
  const lost = held.filter((id) => !known.has(id))
  if (lost.length === 0) return groups
  const options = lost.map((id) => ({ id, name: `Unknown ${type} ${id}`, disabled: true }))
  return [...groups, { label: null, options }]
}

/** A feature's or setting's name as people read it: "Min level" for `min_level`. */
export const titled = (name: string) =>
  name.charAt(0).toUpperCase() + name.slice(1).replaceAll(/[-_]+/g, ' ')

/** The name a setting's control goes by in the form, apart from the form's own fields. */
export const fieldName = (setting: string) => `setting:${setting}`

export const kindOf = ({ type, list }: Setting): Kind => {
  if (type === 'role' || type === 'channel') return list ? 'many' : 'one'
  if (type === 'user' && list) return 'ids'
  return type === 'boolean' && !list ? 'check' : 'text'
}

/** A value as text to edit: a list's items between commas. */
export const asText = (value: SettingValue) => [value].flat().join(', ')

/**
 * What `setting`'s control holds with `value` set, or undefined when nothing is. A checkbox and a picker show the
 * default as theirs; text fields and selects name it where they are empty.
 */
export const heldBy = (
  setting: Setting,
  value: SettingValue | undefined,
): ReadonlyArray<string> => {
  const kind = kindOf(setting)
  if (kind === 'check') return (value ?? setting.default) === true ? ['on'] : []
  if (kind === 'many') return [value ?? setting.default ?? []].flat().map(String)
  const text = value === undefined ? '' : asText(value)
  return text === '' ? [] : [text]
}

const same = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((item) => b.includes(item))

/** What the control's new content asks the setting to be; null resets it. */
const askedBy = (kind: Kind, held: ReadonlyArray<string>) => {
  if (kind === 'check') return held.length > 0
  if (kind === 'many') return held
  const [text] = held
  if (kind === 'ids') return (text ?? '').split(/[\s,]+/).filter(Boolean)
  return text ?? null
}

/** What `form` holds for each control the page showed. Browsers send a text area's line breaks as CRLF. */
export const sent = (form: FormData, shown: ReadonlyArray<Shown>): ReadonlyArray<Shown> =>
  shown.map((control) => ({
    ...control,
    held: form
      .getAll(fieldName(control.name))
      .map((value) => String(value).replaceAll('\r\n', '\n'))
      .filter((value) => value !== ''),
  }))

/** The changes a sent form asks for, by setting: only those whose control no longer holds what the page showed. */
export const changesBetween = (shown: ReadonlyArray<Shown>, now: ReadonlyArray<Shown>) =>
  Object.fromEntries(
    now
      .filter(({ held }, at) => !same(held, shown[at]?.held ?? []))
      .map(({ name, kind, held }) => [name, askedBy(kind, held)]),
  )
