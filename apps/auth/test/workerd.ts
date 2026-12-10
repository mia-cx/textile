import { execFile } from 'node:child_process'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { unstable_readConfig } from 'wrangler'

const run = promisify(execFile)

/** The Worker in `apps/<app>` as `wrangler deploy --env staging` would upload it. */
export const bundle = async (app: string) => {
  const cwd = new URL(`../../${app}/`, import.meta.url).pathname
  const outdir = await mkdtemp(join(tmpdir(), `textile-${app}-`))
  await run(
    join(cwd, 'node_modules/.bin/wrangler'),
    ['deploy', '--dry-run', '--env', 'staging', '--outdir', outdir],
    { cwd },
  )
  const { compatibility_date, compatibility_flags } = unstable_readConfig({
    config: join(cwd, 'wrangler.jsonc'),
    env: 'staging',
  })
  // Text modules, such as the guide central serves, sit beside the bundle; wrangler's own README
  // and the source map don't load.
  const texts = (await readdir(outdir)).filter(
    (file) => file !== 'index.js' && file !== 'README.md' && !file.endsWith('.map'),
  )
  return {
    modulesRoot: outdir,
    modules: [
      { type: 'ESModule' as const, path: join(outdir, 'index.js') },
      ...texts.map((file) => ({ type: 'Text' as const, path: join(outdir, file) })),
    ],
    compatibilityDate: compatibility_date,
    compatibilityFlags: compatibility_flags,
  }
}

/** A request or response as the Discord fake in Node takes it, from Miniflare's. */
export const plain = async (request: {
  method: string
  headers: Headers
  text(): Promise<string>
}) => ({
  method: request.method,
  headers: Object.fromEntries(request.headers),
  ...(['GET', 'HEAD'].includes(request.method) ? {} : { body: await request.text() }),
})
