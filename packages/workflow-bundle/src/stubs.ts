/**
 * Packages that open their own connections, which an isolate can't, and the copy of
 * `@discordjs/collection` discord.js uses. Every bundle takes these sources in their place. Without
 * `undici` and `ws`, discord.js bundles about 0.8 MB larger.
 */
export const STUBS: Readonly<Record<string, string>> = {
  // discord.js fetches URL attachments with undici's own client. In the isolate, that fetch goes
  // through the global one instead, so the broker checks it like any other request.
  undici: 'export const fetch = (...args) => globalThis.fetch(...args)\n',
  // Packages import ws for their own sockets, like discord.js's Gateway connection, which the bot
  // host holds instead. Importing it works; opening a connection says why it can't.
  ws: `export class WebSocket {
  constructor() {
    throw new Error("ws can't open connections in an isolate.")
  }
}

export default WebSocket
`,
  // discord.js pins its own @discordjs/collection. A dependency importing the package gets that
  // same class, so collections from either pass the other's \`instanceof\` checks.
  '@discordjs/collection': "export { Collection } from 'discord.js'\n",
}
