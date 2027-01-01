// What Textile adds to discord.js, and this project's own names. Written by `textile types`.
import type { ApplicationCommandDataResolvable } from 'discord.js'

declare module 'discord.js' {
  interface ClientOptions {
    /** Five-field cron expressions, in UTC, on which this client hears `schedule`. */
    schedules?: ReadonlyArray<string>
    /** The slash commands and context menus that enabling the workflow registers with Discord. */
    commands?: ReadonlyArray<ApplicationCommandDataResolvable>
  }
  interface ClientEvents {
    /** One of the client's `schedules` fell due at `scheduledAt`. */
    schedule: [tick: { readonly cron: string; readonly scheduledAt: Date }]
  }
}
