// The voice tools as agents see them. Workers-safe, so central on Cloudflare lists them beside the
// tools it runs itself, while their calls run on the bot host holding the bot's voice.
import { DiscordGatewayError, defineTool, Snowflake } from '@textile/core'
import { Effect, Schema } from 'effect'
import type { BotVoice } from './voice.ts'

/** Sample rates Opus encodes natively, so `pcm16` needs no resampler. */
export const PCM_SAMPLE_RATES = [8000, 12000, 16000, 24000, 48000] as const

/** Where agents open the voice WebSocket, on the same origin as `/mcp`. */
export const VOICE_PATH = '/voice'

const offline = () =>
  new DiscordGatewayError({
    message: 'The bot is offline: Discord refused its Gateway session.',
    suggestion: 'Voice needs the bot online. Reset its token if Discord rejected it.',
  })

const GuildId = Snowflake.annotate({ description: 'The server (guild) of the voice channel.' })

/** The request bot's voice tools. `voice` finds the bot's voice at call time. */
export const voiceTools = (voice: () => Pick<BotVoice, 'join' | 'leave'> | undefined) => [
  defineTool({
    name: 'discord_voice_join',
    title: 'Join a voice channel',
    description: [
      'Join this bot to a voice channel so it can play audio there, and with receive: true, hear it. The bot needs View Channel, Connect, and Speak.',
      'Joining another channel in the same server moves the bot and closes its open voice socket. Joining the same channel again switches receiving on or off.',
      '',
      `Then open a WebSocket to the returned socket path, on the same host as /mcp (wss: for https:), with the same Authorization header, and X-Discord-Bot-Token if you send it there, adding bot_id if your calls name the bot in it, and codec=opus, codec=opus-rtp, or codec=pcm16&sample_rate=<${PCM_SAMPLE_RATES.join('|')}>&channels=<1|2>.`,
      'codec=opus-rtp is opus with timing, for recording: in each message you receive, between the user ID and the packet, come its 12-byte RTP header as Discord sent it and the milliseconds from the socket opening to its arrival, as 4 bytes, big-endian. You send plain Opus.',
      'Send audio as binary messages: one 20 ms, 48 kHz stereo Opus packet per message, or little-endian 16-bit PCM, interleaved when stereo.',
      'The bot speaks while audio arrives and stops when it pauses.',
      '',
      "With receive: true, the bot first posts a notice in the voice channel's chat whose buttons let anyone opt out of being relayed; it needs Send Messages and Read Message History there. The result's receiving says whether it worked, and reason why not. Set notice to say in it exactly how you use the audio; a new notice text is posted as a new message. If the notice is deleted or edited, the bot stops receiving within about 15 seconds; join again to post it anew.",
      'While receiving, each binary message the socket sends is one speaker: their user ID as 8 bytes, big-endian, then one packet in your codec. Text messages are JSON events: {"type":"join"|"leave","user_id"} and {"type":"speaking","user_id","speaking":true|false}.',
      'People who opted out never appear. Receiving is unsupported by Discord and best-effort: packets may be lost or arrive out of order, and a speaker is heard only once Discord names them.',
    ].join('\n'),
    toolset: 'api',
    risk: 'write',
    scopes: [],
    annotations: { idempotentHint: true, openWorldHint: true },
    input: Schema.Struct({
      guildId: GuildId,
      channelId: Snowflake.annotate({ description: 'The voice channel to join.' }),
      receive: Schema.optional(Schema.Boolean).annotate({
        description: 'Relay what people say to the voice socket, after posting a notice.',
      }),
      notice: Schema.optional(Schema.String).annotate({
        description:
          "With receive: true, exactly how you use the audio, for the people in the channel to read, such as what you record and how long you keep it. It replaces the notice's first line, which otherwise says the bot does not describe its use. The opt-out line and buttons always follow.",
      }),
    }),
    handler: ({
      guildId,
      channelId,
      receive = false,
      notice,
    }: {
      guildId: string
      channelId: string
      receive?: boolean | undefined
      notice?: string | undefined
    }) =>
      Effect.gen(function* () {
        const bot = voice()
        if (bot === undefined) return yield* Effect.fail(offline())
        const joined = yield* Effect.tryPromise({
          try: () => bot.join(guildId, channelId, receive, notice),
          catch: (cause) =>
            new DiscordGatewayError({
              message: cause instanceof Error ? cause.message : String(cause),
              suggestion: 'Call discord_permissions_explain for the channel, then try again.',
            }),
        })
        return { socket: `${VOICE_PATH}?guild_id=${guildId}`, ...joined }
      }),
  }),
  defineTool({
    name: 'discord_voice_leave',
    title: 'Leave a voice channel',
    description:
      "Disconnect this bot from the server's voice channel and close its voice socket. Returns left: false when the bot was not in one.",
    toolset: 'api',
    risk: 'write',
    scopes: [],
    annotations: { idempotentHint: true, openWorldHint: true },
    input: Schema.Struct({ guildId: GuildId }),
    handler: ({ guildId }: { guildId: string }) =>
      Effect.sync(() => ({ left: voice()?.leave(guildId) ?? false })),
  }),
]

/** The voice tools' names: the calls central sends to the bot host holding the bot's voice. */
export const VOICE_TOOL_NAMES: ReadonlySet<string> = new Set(
  voiceTools(() => undefined).map((tool) => tool.name),
)
