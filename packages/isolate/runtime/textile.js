// "textile" as agent code sees it: what a workflow has beyond discord.js. CommonJS, like the
// script itself. Every call is a fetch, which reaches only the broker.

const KV_URL = 'https://kv.textile.internal/'

const kvCall = async (method, key, body) => {
  if (typeof key !== 'string' || key === '') throw new TypeError('A KV key is a non-empty string.')
  // A query parameter, since URL parsing would drop a key like "." or ".." from the path.
  const response = await fetch(`${KV_URL}?key=${encodeURIComponent(key)}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
  })
  if (response.ok || (method === 'GET' && response.status === 404)) return response
  throw new Error((await response.json()).message)
}

/** The workflow's own key-value store. Values are anything JSON can hold. */
exports.kv = {
  /** The value stored under `key`, or undefined. */
  async get(key) {
    const response = await kvCall('GET', key)
    return response.status === 404 ? undefined : response.json()
  },
  async set(key, value) {
    const json = JSON.stringify(value)
    if (json === undefined) throw new TypeError('A KV value must be JSON-serializable.')
    await kvCall('PUT', key, json)
  },
  async delete(key) {
    await kvCall('DELETE', key)
  },
}

const SECRETS_URL = 'https://secrets.textile.internal/'

/**
 * Every secret value this run has read, which the entry module redacts from console output. A run
 * gets its own workerd process, so this holds one run's values, of the secrets it declared.
 */
const loaded = new Set()
Object.defineProperty(exports, 'loadedSecrets', { value: loaded })

/** The bot's secrets that the workflow declared when it was published. */
exports.secrets = {
  /** The value of secret `name`. Throws when the workflow didn't declare it or it isn't set. */
  async get(name) {
    if (typeof name !== 'string' || name === '') {
      throw new TypeError('A secret name is a non-empty string.')
    }
    const response = await fetch(`${SECRETS_URL}?name=${encodeURIComponent(name)}`)
    if (!response.ok) throw new Error((await response.json()).message)
    // A JSON string, since text() would strip a leading byte-order mark from the value.
    const value = await response.json()
    loaded.add(value)
    return value
  },
}

// Settings: a feature's per-server configuration, which people change from inside Discord with
// the feature's own slash command, instead of an agent changing the workflow's source.

/** Discord's application command option types, by the setting types that use them. */
const OPTION_TYPES = { string: 3, integer: 4, boolean: 5, user: 6, channel: 7, role: 8 }
const SUB_COMMAND = 1
const MANAGE_GUILD = 1n << 5n
const GUILD_INSTALL = 0
const GUILD_CONTEXT = 0
const EPHEMERAL = 1 << 6
/** Discord's limits on a command: a name's characters, a description's length, a subcommand's options. */
const NAME = /^[-_a-z0-9]{1,32}$/
const DESCRIPTION_LIMIT = 100
const OPTIONS_LIMIT = 25

/** How a list setting reads one item typed into its text option, or undefined when it can't. */
const ITEM = {
  role: (text) => /^(?:<@&(\d{17,20})>|(\d{17,20}))$/.exec(text)?.slice(1).find(Boolean),
  channel: (text) => /^(?:<#(\d{17,20})>|(\d{17,20}))$/.exec(text)?.slice(1).find(Boolean),
  user: (text) => /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/.exec(text)?.slice(1).find(Boolean),
  integer: (text) => (/^-?\d+$/.test(text) && Number.isSafeInteger(+text) ? +text : undefined),
  boolean: (text) => (/^(?:true|false)$/i.test(text) ? text.toLowerCase() === 'true' : undefined),
  string: (text) => text,
}

/** How people read an ID setting in Discord: as a mention, which never pings. */
const MENTION = { role: (id) => `<@&${id}>`, channel: (id) => `<#${id}>`, user: (id) => `<@${id}>` }
const show = (type, value) => (Object.hasOwn(MENTION, type) ? MENTION[type](value) : String(value))

const checkName = (what, name) => {
  if (!NAME.test(name)) {
    throw new TypeError(
      `${what} "${name}" takes 1 to 32 lowercase letters, digits, dashes, and underscores.`,
    )
  }
}

const checkDescription = (what, description) => {
  if (
    typeof description !== 'string' ||
    description === '' ||
    description.length > DESCRIPTION_LIMIT
  ) {
    throw new TypeError(`${what} needs a description of 1 to ${DESCRIPTION_LIMIT} characters.`)
  }
}

/**
 * Declare a feature's per-server settings once, and get everything around them:
 *
 * ```js
 * const autorole = defineSettings({
 *   name: 'autorole',
 *   description: 'Give new members a role',
 *   settings: {
 *     role: { type: 'role', description: 'The role new members get' },
 *     skipBots: { type: 'boolean', default: true, description: 'Leave bots without it' },
 *   },
 * })
 * ```
 *
 * A setting's `type` is role, channel, user, boolean, integer, or string; `list: true` makes it a
 * list of those, typed into one text option as mentions or IDs separated by spaces or commas
 * (strings by commas). Role, channel, and user settings hold IDs.
 *
 * - `command`: the slash command `/name` with `view`, `set`, and `reset`, visible to members with
 *   Manage Server and only in servers. Register it once with
 *   `client.application.commands.create(autorole.command)`.
 * - `handle(interaction)`: answers that command, re-checking Manage Server since server admins
 *   can override who sees it. Resolves true when the interaction was this command's.
 * - `get(guildId)`: the server's settings, defaults filled in, or undefined until someone in that
 *   server ran `set`: the feature is off there. Unset lists read `[]`.
 *
 * Each server's settings are one KV key, `settings:<name>:<guild ID>`.
 */
exports.defineSettings = ({ name, description, settings }) => {
  checkName('A settings command name', name)
  checkDescription(`/${name}`, description)
  const entries = Object.entries(settings ?? {})
  if (entries.length === 0 || entries.length > OPTIONS_LIMIT) {
    throw new TypeError(`/${name} declares 1 to ${OPTIONS_LIMIT} settings.`)
  }
  for (const [key, setting] of entries) {
    checkName('A setting name', key)
    if (!Object.hasOwn(OPTION_TYPES, setting.type)) {
      throw new TypeError(
        `Setting "${key}" has type ${setting.type}; use ${Object.keys(OPTION_TYPES).join(', ')}.`,
      )
    }
    checkDescription(`Setting "${key}"`, setting.description)
  }

  const keyFor = (guildId) => `settings:${name}:${guildId}`

  const command = {
    name,
    description,
    default_member_permissions: String(MANAGE_GUILD),
    integration_types: [GUILD_INSTALL],
    contexts: [GUILD_CONTEXT],
    options: [
      { type: SUB_COMMAND, name: 'view', description: `Show this server's ${name} settings` },
      {
        type: SUB_COMMAND,
        name: 'set',
        description: `Change ${name} settings, turning it on in this server`,
        options: entries.map(([key, setting]) => ({
          type: setting.list ? OPTION_TYPES.string : OPTION_TYPES[setting.type],
          name: key,
          description: setting.description,
          required: false,
        })),
      },
      {
        type: SUB_COMMAND,
        name: 'reset',
        description: `Reset one setting, or all of them to turn ${name} off in this server`,
        options: [
          {
            type: OPTION_TYPES.string,
            name: 'setting',
            description: 'The setting to reset. Leave it out to reset them all.',
            required: false,
            choices: entries.map(([key]) => ({ name: key, value: key })),
          },
        ],
      },
    ],
  }

  const get = async (guildId) => {
    const stored = await exports.kv.get(keyFor(guildId))
    if (stored === undefined) return undefined
    return Object.fromEntries(
      entries.map(([key, setting]) => [
        key,
        stored[key] ?? setting.default ?? (setting.list ? [] : undefined),
      ]),
    )
  }

  /** The value typed for `key`, or a reason it can't be read. */
  const read = (option, [key, setting]) => {
    if (!setting.list) return { value: option.value }
    const separator = setting.type === 'string' ? /\s*,\s*/ : /[\s,]+/
    const items = []
    for (const text of String(option.value).split(separator).filter(Boolean)) {
      const item = ITEM[setting.type](text)
      if (item === undefined)
        return { error: `Couldn't read \`${text}\` as a ${setting.type} for ${key}.` }
      if (!items.includes(item)) items.push(item)
    }
    return { value: items }
  }

  const summary = (values) => [
    `**/${name}** settings in this server:`,
    ...entries.map(([key, setting]) => {
      const value = values[key]
      const shown =
        value === undefined || (Array.isArray(value) && value.length === 0)
          ? 'not set'
          : [value]
              .flat()
              .map((item) => show(setting.type, item))
              .join(', ')
      return `- ${key}: ${shown}`
    }),
  ]

  const handle = async (interaction) => {
    if (!interaction.isChatInputCommand?.() || interaction.commandName !== name) return false
    const answer = (content) =>
      interaction.reply({ content, flags: EPHEMERAL, allowedMentions: { parse: [] } })
    if (interaction.guildId === null || !interaction.memberPermissions?.has(MANAGE_GUILD)) {
      await answer(`You need Manage Server to configure /${name}.`)
      return true
    }
    const key = keyFor(interaction.guildId)
    const subcommand = interaction.options.getSubcommand()

    if (subcommand === 'set') {
      const stored = (await exports.kv.get(key)) ?? {}
      for (const entry of entries) {
        const option = interaction.options.get(entry[0])
        if (option === null) continue
        const { value, error } = read(option, entry)
        if (error !== undefined) {
          await answer(error)
          return true
        }
        stored[entry[0]] = value
      }
      await exports.kv.set(key, stored)
    } else if (subcommand === 'reset') {
      const setting = interaction.options.getString('setting')
      const stored = setting === null ? undefined : await exports.kv.get(key)
      if (stored === undefined) {
        await exports.kv.delete(key)
      } else {
        delete stored[setting]
        await exports.kv.set(key, stored)
      }
    }

    const values = await get(interaction.guildId)
    await answer(
      values === undefined
        ? `/${name} is off in this server. Turn it on with \`/${name} set\`.`
        : summary(values).join('\n'),
    )
    return true
  }

  return { command, get, handle }
}
