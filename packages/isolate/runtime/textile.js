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

/**
 * The bot's D1 database, bound as `DB` to the user Worker of a revision that declares it, which
 * the entry module hands over as each request starts. A workerd process on a bot host has none.
 */
let database
Object.defineProperty(exports, 'useDatabase', {
  value: (binding) => {
    database = binding
  },
})

const bound = () => {
  if (database !== undefined) return database
  throw new Error(
    "This workflow has no database. Publish it with `database: true` to use the bot's database. It is there only where workflows run as user Workers on Workers for Platforms, not on a self-hosted runner.",
  )
}

/**
 * The bot's D1 database, shared by every workflow of the bot that declares it, with D1's own API.
 * `batch` runs its statements as one transaction.
 */
exports.db = {
  prepare: (query) => bound().prepare(query),
  batch: (statements) => bound().batch(statements),
  exec: (query) => bound().exec(query),
  withSession: (constraint) => bound().withSession(constraint),
}

const SCHEDULES_URL = 'https://schedules.textile.internal/'

/** The workflow's own exports, which the entry module hands over once it loaded the workflow. */
let workflowExports = {}
Object.defineProperty(exports, 'useExports', {
  value: (exported) => {
    workflowExports = exported ?? {}
  },
})

/**
 * The name `handler` is exported under, found by identity among the workflow's top-level exports:
 * only an export can be called again in a later run. Otherwise it throws before anything is stored,
 * as publishing refuses the calls it can see (`unexportedHandlers` in packages/workflow-bundle),
 * in the same words.
 */
const exportNameOf = (handler) => {
  const name =
    typeof handler === 'function'
      ? Object.keys(workflowExports).find((key) => workflowExports[key] === handler)
      : undefined
  if (name !== undefined) return name
  const shown =
    typeof handler === 'function' ? handler.name || 'an anonymous function' : 'not a function'
  throw new TypeError(
    `schedule() is given ${shown} as its handler, which is not a top-level export. Each run ends with its work, so a later run can only call a top-level export. Export the handler, as in \`export async function lift(payload) { ... }\`, and pass it to schedule() by name.`,
  )
}

const scheduleCall = async (query, init) => {
  const response = await fetch(`${SCHEDULES_URL}${query}`, init)
  if (!response.ok) throw new Error((await response.json()).message)
  return response.json()
}

/**
 * Call `handler`, a top-level export, in a fresh run at `when` with `payload`: a five-field cron
 * string in UTC repeats; a duration (milliseconds, or text like '90s', '10m', '2h', '7d') or a
 * Date runs once. The payload is plain data, as JSON keeps it. Resolves the schedule's ID.
 */
exports.schedule = async (when, handler, payload = null) => {
  const name = exportNameOf(handler)
  if (when instanceof Date && Number.isNaN(when.getTime())) {
    throw new TypeError("schedule()'s `when` is an invalid Date.")
  }
  const { id } = await scheduleCall('', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      when: when instanceof Date ? { at: when.getTime() } : when,
      handler: name,
      payload,
    }),
  })
  return id
}

/** Cancel schedule `id`. Resolves whether it was still pending. */
exports.unschedule = async (id) => {
  if (typeof id !== 'string') throw new TypeError('unschedule() takes the ID schedule() resolved.')
  const { cancelled } = await scheduleCall(`?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
  return cancelled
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

const AGENTS_URL = 'https://agents.textile.internal/'
/** A connected agent's name, as the broker checks it (`AGENT_NAME` in src/broker.ts). */
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
/** Where a button names the agent it answers: `textile-agent:<name>:<question>:<option>`. */
const AGENT_PREFIX = 'textile-agent:'

/**
 * Hand `event`, plain data as JSON keeps it, to the program connected as `name`: an agent, or any
 * program that speaks the socket's messages. Resolves what became of it (`AgentDelivery` in
 * src/broker.ts): `taken` or `refused` as the program answered, `offline` when none is connected,
 * or `unconfirmed` when it didn't answer in time and may still act on it.
 */
const deliver = async (name, event) => {
  const response = await fetch(AGENTS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, event }),
  })
  const answer = await response.json()
  if (!response.ok) throw new Error(answer.message)
  return answer.delivery
}

/** The agents people keep running on their own machine, connected with Textile's agent script. */
exports.agents = {
  deliver,
  /**
   * Let people talk to agent `name` through this bot: it gets each direct message to the bot and
   * each message that mentions the bot, and answers in the same channel by itself. Its questions
   * come with buttons, whose clicks go back to it. It takes only what the person running it lets
   * through, themselves unless they allow others, and the bot says so when it isn't connected.
   */
  connect(client, name) {
    if (typeof name !== 'string' || !AGENT_NAME.test(name)) {
      throw new TypeError("An agent's name takes 1 to 32 lowercase letters, digits, and dashes.")
    }
    /** What the bot says when the agent didn't answer for itself. */
    const missed = {
      offline: `**${name}** isn't connected right now.`,
      unconfirmed: `**${name}** hasn't confirmed it got this, so it may still act on it. Check before you send it again.`,
    }

    client.on('messageCreate', async (message) => {
      if (message.author.bot) return
      if (message.guildId !== null && !message.mentions.users.has(client.user.id)) return
      const content = message.content.replaceAll(`<@${client.user.id}>`, '').trim()
      const files = [...message.attachments.values()].map((file) => ({
        name: file.name,
        url: file.url,
        type: file.contentType,
      }))
      if (content === '' && files.length === 0) return
      const delivery = await deliver(name, {
        kind: 'message',
        id: message.id,
        channelId: message.channelId,
        author: { id: message.author.id, name: message.author.username },
        content,
        files,
      })
      if (missed[delivery] !== undefined)
        await message.reply({ content: missed[delivery], allowedMentions: { parse: [] } })
    })

    client.on('interactionCreate', async (interaction) => {
      const prefix = `${AGENT_PREFIX}${name}:`
      if (!interaction.isButton() || !interaction.customId.startsWith(prefix)) return
      const [question, option] = interaction.customId.slice(prefix.length).split(':')
      // Discord waits three seconds, and the agent may take longer to confirm.
      await interaction.deferUpdate()
      const delivery = await deliver(name, {
        kind: 'choice',
        question,
        option: Number(option),
        author: { id: interaction.user.id, name: interaction.user.username },
      })
      if (delivery === 'taken') return
      await interaction.followUp({
        content: missed[delivery] ?? 'This question is closed, or not yours to answer.',
        flags: EPHEMERAL,
      })
    })
  },
}

// Settings: a feature's per-server configuration, which people change from inside Discord with
// the feature's own slash command, instead of an agent changing the workflow's source.

/** Discord's application command option types, by the setting types that use them. */
const OPTION_TYPES = { string: 3, integer: 4, boolean: 5, user: 6, channel: 7, role: 8 }
const SUB_COMMAND = 1
const MANAGE_GUILD = 1n << 5n
const MANAGE_ROLES = 1n << 28n
const GUILD_INSTALL = 0
const GUILD_CONTEXT = 0
const EPHEMERAL = 1 << 6
const IS_COMPONENTS_V2 = 1 << 15
/** The message components `set` answers with: text, and a row holding one select. */
const TEXT_DISPLAY = 10
const ACTION_ROW = 1
/** The select that picks each kind of ID, which a list of them is chosen with instead of typed. */
const SELECT_TYPES = { user: 5, role: 6, channel: 8 }
/** Where a select's custom ID names the feature and setting it picks for. */
const PICKER_PREFIX = 'textile-settings:'
/**
 * Discord's caps: a select picks at most 25 items, and a message holds 40 components, so the
 * heading and three for each list leave room for 13 lists.
 */
const PICK_LIMIT = 25
const PICKERS_LIMIT = 13
/** What `set`'s heading may take, leaving room for the lists' labels in a message's 4,000 characters. */
const HEADING_LIMIT = 1800
/** Discord's limits on a command: a name's characters, a description's length, a subcommand's options. */
const NAME = /^[-_a-z0-9]{1,32}$/
const DESCRIPTION_LIMIT = 100
const OPTIONS_LIMIT = 25
/** Discord's cap on a text option's `max_length`, and the lengths a setting takes unless it says. */
const TEXT_LIMIT_MAX = 6000
const TEXT_LIMIT = { string: 100, list: 1000 }
/** Discord's cap on a message's content; a longer answer goes in a file. */
const MESSAGE_LIMIT = 2000
/** How much of a typed item an error quotes back. */
const QUOTE_LIMIT = 40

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

const quote = (text) => `\`${text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT)}…` : text}\``

/** Whether a setting is a list of roles, channels, or users, which people pick with a select. */
const isPicked = (setting) => setting.list === true && Object.hasOwn(SELECT_TYPES, setting.type)
/** Whether a setting is typed into a text option, which caps its length. */
const isText = (setting) =>
  !isPicked(setting) && (setting.list === true || setting.type === 'string')
const textLimit = (setting) =>
  setting.maxLength ?? (setting.list ? TEXT_LIMIT.list : TEXT_LIMIT.string)

/**
 * Why the member behind `interaction` can't hand out the roles `ids`, or undefined when they can.
 * The bot grants a configured role with its own permissions, so the member choosing it must be
 * able to grant it themselves: the owner, or a member with Manage Roles server-wide choosing a
 * role below their highest. No one can choose @everyone or a role an integration manages.
 */
const roleRefusal = async (interaction, ids) => {
  // A run's guild is a stand-in: fetching it fills in its owner and its roles.
  const guild = await interaction.guild.fetch()
  const owner = guild.ownerId === interaction.user.id
  // Server-wide, from the member's roles and @everyone, with Administrator implying it:
  // `memberPermissions` counts the channel's overwrites, and roles are granted server-wide.
  if (!owner && !interaction.member.permissions.has(MANAGE_ROLES)) {
    return 'You need Manage Roles to choose roles.'
  }
  for (const id of ids) {
    const role = guild.roles.cache.get(id)
    if (role === undefined || id === guild.id) return `${show('role', id)} can't be given out.`
    if (role.managed)
      return `${show('role', id)} belongs to an integration, so no one can give it out.`
    if (!owner && role.comparePositionTo(interaction.member.roles.highest) >= 0) {
      return `${show('role', id)} isn't below your highest role, so you can't give it out.`
    }
  }
  return undefined
}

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
 *     bots: { type: 'boolean', default: false, description: 'Give bots the role too' },
 *   },
 * })
 * ```
 *
 * A setting's `type` is role, channel, user, boolean, integer, or string; `list: true` makes it a
 * list of those. Role, channel, and user settings hold IDs. A list of roles, channels, or users,
 * at most 25 of them, is picked with a select, which `set` answers with; a feature has at most 13
 * such lists. Any other list is typed into one text option, separated by spaces or commas
 * (strings by commas). A string or typed list takes `maxLength` characters, 100 for a string and
 * 1,000 for a list unless it says, up to 6,000.
 *
 * - `command`: the slash command `/name` with `view`, `set`, and `reset`, visible to members with
 *   Manage Server and only in servers. Register it once with
 *   `client.application.commands.create(autorole.command)`.
 * - `handle(interaction)`: answers that command, and its selects, re-checking Manage Server since
 *   server admins can override who sees it. `set` saves the options given, then, for a feature
 *   with picked lists, answers with a select for each, holding what's saved; each choice saves at
 *   once. Only a member who could grant a role themselves may choose it for a role setting, which
 *   fetches the guild: grant the `guild` family. An answer too long for one message comes as a
 *   file. Resolves true when the interaction was this command's or one of its selects'.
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
  const picked = entries.filter(([, setting]) => isPicked(setting))
  if (picked.length > PICKERS_LIMIT) {
    throw new TypeError(
      `/${name} declares more than ${PICKERS_LIMIT} lists of roles, channels, or users, which one message can't hold.`,
    )
  }
  for (const [key, setting] of entries) {
    checkName('A setting name', key)
    if (!Object.hasOwn(OPTION_TYPES, setting.type)) {
      throw new TypeError(
        `Setting "${key}" has type ${setting.type}; use ${Object.keys(OPTION_TYPES).join(', ')}.`,
      )
    }
    checkDescription(`Setting "${key}"`, setting.description)
    const { maxLength } = setting
    if (maxLength === undefined) continue
    if (
      !isText(setting) ||
      !Number.isInteger(maxLength) ||
      maxLength < 1 ||
      maxLength > TEXT_LIMIT_MAX
    ) {
      throw new TypeError(
        `Setting "${key}" takes a maxLength of 1 to ${TEXT_LIMIT_MAX} only as a string or a typed list.`,
      )
    }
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
        options: entries
          .filter(([, setting]) => !isPicked(setting))
          .map(([key, setting]) => ({
            type: setting.list ? OPTION_TYPES.string : OPTION_TYPES[setting.type],
            name: key,
            description: setting.description,
            required: false,
            ...(isText(setting) ? { max_length: textLimit(setting) } : {}),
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

  /** `stored` with every setting it lacks at its default; an unset list is `[]`. */
  const fill = (stored) =>
    Object.fromEntries(
      entries.map(([key, setting]) => [
        key,
        stored[key] ?? setting.default ?? (setting.list ? [] : undefined),
      ]),
    )

  const get = async (guildId) => {
    const stored = await exports.kv.get(keyFor(guildId))
    return stored === undefined ? undefined : fill(stored)
  }

  /** The value typed for `key`, or a reason it can't be read. Discord caps the length; so do we. */
  const read = (option, [key, setting]) => {
    if (isText(setting) && String(option.value).length > textLimit(setting)) {
      return { error: `${key} takes at most ${textLimit(setting)} characters.` }
    }
    if (!setting.list) return { value: option.value }
    const separator = setting.type === 'string' ? /\s*,\s*/ : /[\s,]+/
    const items = []
    for (const text of String(option.value).split(separator).filter(Boolean)) {
      const item = ITEM[setting.type](text)
      if (item === undefined) {
        return { error: `Couldn't read ${quote(text)} as a ${setting.type} for ${key}.` }
      }
      if (!items.includes(item)) items.push(item)
    }
    return { value: items }
  }

  /** Every change a `set` asks for, or the first reason one can't be made. */
  const changesIn = async (interaction) => {
    const changes = {}
    const roles = []
    for (const entry of entries) {
      const option = interaction.options.get(entry[0])
      if (option === null) continue
      const { value, error } = read(option, entry)
      if (error !== undefined) return { error }
      changes[entry[0]] = value
      if (entry[1].type === 'role') roles.push(...[value].flat())
    }
    const error = roles.length === 0 ? undefined : await roleRefusal(interaction, roles)
    return error === undefined ? { changes } : { error }
  }

  /** One line per setting in `shown`, as people read it. */
  const lines = (values, shown) =>
    shown.map(([key, setting]) => {
      const value = values[key]
      const text =
        value === undefined || (Array.isArray(value) && value.length === 0)
          ? 'not set'
          : [value]
              .flat()
              .map((item) => show(setting.type, item))
              .join(', ')
      return `- ${key}: ${text}`
    })

  const summary = (values) => [`**/${name}** settings in this server:`, ...lines(values, entries)]

  const pickerPrefix = `${PICKER_PREFIX}${name}:`
  const typed = entries.filter(([, setting]) => !isPicked(setting))
  /** Above the selects: the typed settings, unless they're too long, and `/name view` has them. */
  const heading = (values) => {
    const title = `**/${name}** settings in this server. Each choice below saves at once.`
    const full = [title, ...lines(values, typed)].join('\n')
    return full.length <= HEADING_LIMIT ? full : `${title} \`/${name} view\` shows the others.`
  }
  /** A select for each picked list, holding what's saved, below `notice`, as a refusal. */
  const pickers = (values, notice) => [
    {
      type: TEXT_DISPLAY,
      content: notice === undefined ? heading(values) : `${notice}\n\n${heading(values)}`,
    },
    ...picked.flatMap(([key, setting]) => [
      { type: TEXT_DISPLAY, content: `**${key}**: ${setting.description}` },
      {
        type: ACTION_ROW,
        components: [
          {
            type: SELECT_TYPES[setting.type],
            custom_id: `${pickerPrefix}${key}`,
            min_values: 0,
            max_values: PICK_LIMIT,
            default_values: values[key]
              .slice(0, PICK_LIMIT)
              .map((id) => ({ id, type: setting.type })),
          },
        ],
      },
    ]),
  ]

  /** Save what one of `set`'s selects chose, and show the selects again with it. */
  const pick = async (interaction) => {
    const key = keyFor(interaction.guildId)
    const entry = picked.find(([setting]) => `${pickerPrefix}${setting}` === interaction.customId)
    const ids = [...new Set(interaction.values)]
    const refusal =
      entry === undefined
        ? 'That setting no longer exists.'
        : entry[1].type === 'role' && ids.length > 0
          ? await roleRefusal(interaction, ids)
          : undefined
    const stored = (await exports.kv.get(key)) ?? {}
    if (refusal === undefined) {
      stored[entry[0]] = ids
      await exports.kv.set(key, stored)
    }
    // Shown again either way, so a refused choice goes back to what's saved.
    await interaction.update({
      components: pickers(fill(stored), refusal),
      allowedMentions: { parse: [] },
    })
  }

  const handle = async (interaction) => {
    const picking =
      interaction.isAnySelectMenu?.() === true && interaction.customId.startsWith(pickerPrefix)
    const commanded =
      interaction.isChatInputCommand?.() === true && interaction.commandName === name
    if (!picking && !commanded) return false
    const answer = (content) =>
      interaction.reply({
        flags: EPHEMERAL,
        allowedMentions: { parse: [] },
        ...(content.length <= MESSAGE_LIMIT
          ? { content }
          : {
              content: `**/${name}** settings in this server are in the attached file.`,
              files: [
                { attachment: new TextEncoder().encode(content), name: `${name}-settings.md` },
              ],
            }),
      })
    if (interaction.guildId === null || !interaction.memberPermissions?.has(MANAGE_GUILD)) {
      await answer(`You need Manage Server to configure /${name}.`)
      return true
    }
    if (picking) {
      await pick(interaction)
      return true
    }
    const key = keyFor(interaction.guildId)
    const subcommand = interaction.options.getSubcommand()

    if (subcommand === 'set') {
      const { changes, error } = await changesIn(interaction)
      if (error !== undefined) {
        await answer(error)
        return true
      }
      await exports.kv.set(key, { ...(await exports.kv.get(key)), ...changes })
      if (picked.length > 0) {
        await interaction.reply({
          flags: EPHEMERAL | IS_COMPONENTS_V2,
          allowedMentions: { parse: [] },
          components: pickers(await get(interaction.guildId)),
        })
        return true
      }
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
