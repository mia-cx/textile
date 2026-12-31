import type { Storage, VoiceOptOutChange, VoiceOptOutScope } from '@textile/storage'

/** Prefix of the custom IDs on Textile's own buttons. Clicks on them never reach workflows. */
export const CONSENT_PREFIX = 'textile:voice:'

const BUTTON = 2
const ACTION_ROW = 1
const SECONDARY = 2
const MESSAGE_COMPONENT = 3
const EPHEMERAL = 1 << 6
/** Interaction callbacks: a new reply to come, or an edit to come of the clicked message. */
const DEFERRED_REPLY = 5
const DEFERRED_UPDATE = 6

/** The notice's two buttons, and the undo that follows each. */
const Buttons = {
  'opt-out:bot': { label: 'Opt out here', optedOut: true, scope: 'bot' },
  'opt-out:all': { label: 'Opt out of all Textile bots', optedOut: true, scope: 'all' },
  'undo:bot': { label: 'Undo', optedOut: false, scope: 'bot' },
  'undo:all': { label: 'Undo', optedOut: false, scope: 'all' },
} as const
type ButtonId = keyof typeof Buttons
type ButtonScope = (typeof Buttons)[ButtonId]['scope']
/** Own keys only: `in` would also take `toString` and the rest of Object's prototype. */
const isButton = (id: string): id is ButtonId => Object.hasOwn(Buttons, id)

const Copy = {
  /** The notice's first line, unless the bot says itself how it uses the audio. */
  undescribed:
    "Audio from this channel is being shared with a bot. The bot does not describe how it's being used. Possibilities include: AI transcriptions, storing as training data, Speech-to-Speech.",
  /** The notice's last line, whatever comes before it. */
  optOut: 'You can opt out of having *your* voice shared with the bot below.',
  'opt-out:bot': "I won't relay your voice in this server.",
  'opt-out:all': 'No Textile bot will relay your voice.',
  'undo:bot': 'I can relay your voice in this server again.',
  'undo:all': 'Textile bots can relay your voice again.',
  failed: "I couldn't save that. Try again.",
} as const
/** The answer to an undo that isn't the person's newest opt-out's: they stay opted out. */
const outdated = (kind: ButtonScope) =>
  `This button is out of date, so you're still opted out. To undo that, press "${Buttons[`opt-out:${kind}`].label}" under my voice notice again, then Undo in my reply.`

const button = (id: ButtonId, suffix = '') => ({
  type: BUTTON,
  style: SECONDARY,
  label: Buttons[id].label,
  custom_id: `${CONSENT_PREFIX}${id}${suffix}`,
})
const row = (...components: ReadonlyArray<ReturnType<typeof button>>) => ({
  type: ACTION_ROW,
  components,
})
const NOTICE_BUTTONS = [row(button('opt-out:bot'), button('opt-out:all'))]
/**
 * The undo of the opt-out that click `optOutId` made. The ID is what makes the button count: Discord
 * tells only Textile about clicks on its buttons, so no workflow can name one, and storage keeps
 * it with the opt-out, for every bot host.
 */
const undoRow = (kind: ButtonScope, optOutId: string) => row(button(`undo:${kind}`, `:${optOutId}`))

/** A click on a button, as `INTERACTION_CREATE` carries it. */
interface Click {
  readonly id: string
  readonly application_id: string
  readonly token: string
  readonly type: number
  readonly guild_id?: string
  readonly member?: { readonly user?: { readonly id?: string } }
  readonly data?: { readonly custom_id?: string }
}

/** Discord's answer about the notice: the message, or what is wrong with it. */
interface MessageAnswer {
  readonly id?: string
  /** When the message was edited, or null. */
  readonly edited_timestamp?: string | null
  readonly components?: ReadonlyArray<{
    readonly components?: ReadonlyArray<{
      readonly custom_id?: string
      readonly label?: string
      readonly disabled?: boolean
    }>
  }>
  readonly message?: string
  readonly errors?: {
    readonly content?: { readonly _errors?: ReadonlyArray<{ readonly message?: string }> }
  }
}

/** A message's buttons as people see and use them, to compare. */
const buttonsIn = ({ components = [] }: MessageAnswer) =>
  JSON.stringify(
    components
      .flatMap((row) => row.components ?? [])
      .map(({ custom_id, label, disabled = false }) => [custom_id, label, disabled]),
  )

export interface ConsentOptions {
  readonly storage: Pick<Storage, 'setVoiceOptOut' | 'voiceOptedOut'>
  /** Reaches Discord's REST API. */
  readonly discordFetch: typeof fetch
  /**
   * Whether this process may call Discord as the bot, asked before each such call: one process at
   * a time may, and it can change while a notice waits on Discord.
   */
  readonly owns: (botId: string) => Promise<boolean>
  readonly apiUrl: string
  readonly log: (message: string) => void
  /** A person's opt-out changed: this process's voices apply it without waiting for storage. */
  readonly changed: (change: VoiceOptOutChange) => void
}

/** A notice that is up, by its message ID, or why it isn't. */
export type PostedNotice = { readonly messageId: string } | { readonly refused: string }

export interface Consent {
  /**
   * Post the notice in a voice channel's chat, as the bot. `use` is how the bot says it uses the
   * audio, in place of the default first line; the opt-out line and buttons always follow.
   */
  readonly notice: (
    botId: string,
    token: string,
    channelId: string,
    use: string | undefined,
  ) => Promise<PostedNotice>
  /**
   * Why a posted notice no longer lets the bot receive: it was deleted or edited, or the bot may
   * not look. `undefined` while it is up as posted, and while Discord doesn't say.
   */
  readonly noticeGone: (
    botId: string,
    token: string,
    channelId: string,
    messageId: string,
  ) => Promise<string | undefined>
  /** Whether a person opted out of relay by this bot in this server, or by every bot. */
  readonly optedOut: (botId: string, guildId: string, userId: string) => Promise<boolean>
  /**
   * Answer a click on one of Textile's buttons: acknowledge it at once, record the opt-out or its
   * undo, then say so in the reply. False when the interaction isn't Textile's, so it goes on to
   * the bot's workflows.
   */
  readonly answer: (botId: string, interaction: unknown) => boolean
}

/**
 * The notice a bot posts before relaying anyone's voice, and the opt-outs its buttons record:
 * from this bot in this server, or from every bot Textile hosts.
 */
export const createConsent = ({
  storage,
  discordFetch,
  owns,
  apiUrl,
  log,
  changed,
}: ConsentOptions): Consent => {
  /** A call authorized by the bot's token, which only the process that owns the bot makes. */
  const asBot = async (botId: string, path: string, init: RequestInit) => {
    if (!(await owns(botId))) throw new Error(`This process no longer serves bot ${botId}.`)
    return discordFetch(`${apiUrl}${path}`, init)
  }
  /** Each person's opt-out writes, chained so an undo never lands before the opt-out it undoes. */
  const clicks = new Map<string, Promise<unknown>>()

  /** An interaction's callback or follow-up, which its token authorizes. */
  const call = async (method: string, path: string, body: unknown) => {
    const response = await discordFetch(`${apiUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`Discord answered ${response.status}`)
  }

  /**
   * Record a click that opts out, as `optOutId`, or that undoes the opt-out click `optOutId` made.
   * Resolves to the reply that says what happened.
   */
  const record = async (
    botId: string,
    id: ButtonId,
    guildId: string,
    userId: string,
    optOutId: string,
  ) => {
    const { optedOut, scope: kind } = Buttons[id]
    const scope: VoiceOptOutScope = kind === 'all' ? { everywhere: true } : { botId, guildId }
    try {
      const done = await storage.setVoiceOptOut(scope, userId, optedOut, optOutId)
      if (!done) return { content: outdated(kind), components: [] }
      changed({ scope, userId, optedOut })
      // Then look again, in case another host changed it since.
      if (optedOut) changed({ scope, userId, optedOut: false })
      return { content: Copy[id], components: optedOut ? [undoRow(kind, optOutId)] : [] }
    } catch (cause) {
      log(`Recording a voice opt-out for bot ${botId} failed: ${String(cause)}`)
      // A failed undo keeps its button; a failed opt-out leaves the notice's buttons to retry.
      return { content: Copy.failed, components: optedOut ? [] : [undoRow(kind, optOutId)] }
    }
  }

  const noticeGone: Consent['noticeGone'] = async (botId, token, channelId, messageId) => {
    const response = await asBot(botId, `/channels/${channelId}/messages/${messageId}`, {
      headers: { authorization: `Bot ${token}` },
    }).catch(() => undefined)
    if (response?.status === 404) {
      return "The bot's notice was deleted from the voice channel's chat, so it only sends audio. Join again to post it anew."
    }
    if (response?.status === 403) {
      return "The bot can't check that its notice stays up in the voice channel's chat, so it only sends audio. Receiving needs Read Message History there."
    }
    const message = (await response?.json().catch(() => undefined)) as MessageAnswer | undefined
    if (!response?.ok || message === undefined) return undefined
    // Textile never edits a notice, and an edit's time stays even if the text is put back.
    if (
      message.edited_timestamp != null ||
      buttonsIn(message) !== buttonsIn({ components: NOTICE_BUTTONS })
    ) {
      return "The bot's notice was edited in the voice channel's chat, so it only sends audio. Join again to post it anew."
    }
    return undefined
  }

  return {
    noticeGone,
    notice: async (botId, token, channelId, use) => {
      // With an Interactions Endpoint URL, Discord sends clicks there, not over the Gateway, so
      // nobody could opt out.
      const application = await asBot(botId, '/applications/@me', {
        headers: { authorization: `Bot ${token}` },
      }).catch(() => undefined)
      if (!application?.ok) {
        return {
          refused: `The bot couldn't check how Discord delivers its button clicks${application === undefined ? '' : ` (HTTP ${application.status})`}, so it only sends audio. Join again to retry.`,
        }
      }
      const body = (await application.json().catch(() => undefined)) as
        | { readonly interactions_endpoint_url?: string | null }
        | undefined
      if (body === undefined) {
        return {
          refused:
            "The bot couldn't check how Discord delivers its button clicks, so it only sends audio. Join again to retry.",
        }
      }
      if (body.interactions_endpoint_url) {
        return {
          refused:
            "The bot's application has an Interactions Endpoint URL, so Discord sends clicks on the notice's opt-out buttons there and nobody could opt out. It only sends audio; remove the URL in the Developer Portal to receive.",
        }
      }
      const response = await asBot(botId, `/channels/${channelId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          content: `${use ?? Copy.undescribed}\n${Copy.optOut}`,
          allowed_mentions: { parse: [] },
          components: NOTICE_BUTTONS,
        }),
      }).catch(() => undefined)
      const answer = (await response?.json().catch(() => undefined)) as MessageAnswer | undefined
      if (response?.ok && answer?.id !== undefined) {
        const gone = await noticeGone(botId, token, channelId, answer.id)
        return gone === undefined ? { messageId: answer.id } : { refused: gone }
      }
      if (response?.status === 403) {
        return {
          refused:
            "The bot couldn't post its notice in the voice channel's chat, so it only sends audio. Receiving needs View Channel and Send Messages there.",
        }
      }
      if (response?.status === 400) {
        const why = answer?.errors?.content?._errors?.[0]?.message ?? answer?.message
        return {
          refused: `Discord refused the notice's text${why === undefined ? '' : ` (${why})`}, so the bot only sends audio. Change the notice and join again.`,
        }
      }
      return {
        refused: `The bot couldn't post its notice in the voice channel's chat${response === undefined ? '' : ` (HTTP ${response.status})`}, so it only sends audio. Join again to retry.`,
      }
    },
    optedOut: (botId, guildId, userId) => storage.voiceOptedOut(botId, guildId, userId),
    answer: (botId, interaction) => {
      const click = interaction as Click
      const customId = click.data?.custom_id
      if (click.type !== MESSAGE_COMPONENT || !customId?.startsWith(CONSENT_PREFIX)) return false
      const [action, kind, undoes = ''] = customId.slice(CONSENT_PREFIX.length).split(':')
      const id = `${action}:${kind}`
      const userId = click.member?.user?.id
      // Notices are only posted in servers, so a click without one isn't from a notice.
      if (!isButton(id) || click.guild_id === undefined || userId === undefined) return true
      const guildId = click.guild_id
      // Discord drops an answer that takes over three seconds, so acknowledge at once: the
      // notice's buttons get a new ephemeral reply, and an undo will edit the reply it sits on.
      const acknowledged = call(
        'POST',
        `/interactions/${click.id}/${click.token}/callback`,
        Buttons[id].optedOut
          ? { type: DEFERRED_REPLY, data: { flags: EPHEMERAL } }
          : { type: DEFERRED_UPDATE },
      )
      // Only the writes take turns: a slow reply never holds up the next click's opt-out.
      const stored = (clicks.get(userId) ?? Promise.resolve()).then(() =>
        record(botId, id, guildId, userId, Buttons[id].optedOut ? click.id : undoes),
      )
      clicks.set(userId, stored)
      void stored.then(() => {
        if (clicks.get(userId) === stored) clicks.delete(userId)
      })
      // A click whose acknowledgement failed is still saved; only its reply is lost.
      Promise.all([stored, acknowledged])
        .then(([reply]) =>
          call(
            'PATCH',
            `/webhooks/${click.application_id}/${click.token}/messages/@original`,
            reply,
          ),
        )
        .catch((cause) =>
          log(`Answering a voice opt-out for bot ${botId} failed: ${String(cause)}`),
        )
      return true
    },
  }
}
