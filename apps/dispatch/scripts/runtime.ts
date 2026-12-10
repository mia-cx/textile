// Writes the runtime every user Worker carries (entry.js, the shimmed discord.js, and `textile`) to
// .runtime/modules.txt, as JSON the dispatch Worker imports as text. A Worker can't run esbuild, so
// it is built here, before wrangler bundles the Worker (`build` in wrangler.jsonc).
import { mkdir, writeFile } from 'node:fs/promises'
import { loadRuntime } from '@textile/isolate'

const OUT = new URL('../.runtime/', import.meta.url)

await mkdir(OUT, { recursive: true })
await writeFile(new URL('modules.txt', OUT), JSON.stringify(await loadRuntime()))
