// What the npm package has in place of `@textile/isolate/runtime`: the same modules, built by pack.ts
// into the file beside this code. Building them takes discord.js and this repository.
import { readFile } from 'node:fs/promises'

export const loadRuntime: typeof import('@textile/isolate/runtime').loadRuntime = async () =>
  JSON.parse(await readFile(new URL('./runtime.json', import.meta.url), 'utf8'))
