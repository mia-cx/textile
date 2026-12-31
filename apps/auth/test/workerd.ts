import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { unstable_readConfig } from 'wrangler'

const run = promisify(execFile)

/**
 * The modules `wrangler deploy --dry-run` writes for the Worker in `apps/<app>`, read into memory:
 * its bundle, and each file `keep` keeps as a text module. The output directory is removed before
 * this returns, since every test run makes one, several megabytes each, in a `/tmp` that can be
 * memory.
 */
export const dryRun = async (app: string, keep: (file: string) => boolean) => {
  const cwd = new URL(`../../${app}/`, import.meta.url).pathname
  const outdir = await mkdtemp(join(tmpdir(), `textile-${app}-`))
  try {
    await run(
      join(cwd, 'node_modules/.bin/wrangler'),
      ['deploy', '--dry-run', '--env', 'staging', '--outdir', outdir],
      { cwd },
    )
    const texts = (await readdir(outdir)).filter((file) => file !== 'index.js' && keep(file))
    const read = (file: string) => readFile(join(outdir, file), 'utf8')
    return {
      cwd,
      // Named by path as before; Miniflare takes the contents and never reads the files.
      modulesRoot: outdir,
      modules: [
        {
          type: 'ESModule' as const,
          path: join(outdir, 'index.js'),
          contents: await read('index.js'),
        },
        ...(await Promise.all(
          texts.map(async (file) => ({
            type: 'Text' as const,
            path: join(outdir, file),
            contents: await read(file),
          })),
        )),
      ],
    }
  } finally {
    await rm(outdir, { recursive: true, force: true })
  }
}

/** The auth Worker's rate limits, letting one caller make `limit` sign-in requests a minute. */
export const signInsPerCaller = (limit: number) => ({
  SIGN_INS_PER_CALLER: { namespace_id: '1', simple: { limit, period: 60 as const } },
})

/** The Worker in `apps/<app>` as `wrangler deploy --env staging` would upload it. */
export const bundle = async (app: string) => {
  // Text modules, such as the guide central serves, sit beside the bundle; wrangler's own README
  // and the source map don't load.
  const { cwd, ...built } = await dryRun(
    app,
    (file) => file !== 'README.md' && !file.endsWith('.map'),
  )
  const { compatibility_date, compatibility_flags, ratelimits } = unstable_readConfig({
    config: join(cwd, 'wrangler.jsonc'),
    env: 'staging',
  })
  return {
    ...built,
    ratelimits: {
      ...Object.fromEntries(ratelimits.map(({ name, ...limit }) => [name, limit])),
      // A test file signs many people in from this one computer.
      ...(app === 'auth' ? signInsPerCaller(10_000) : {}),
    },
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
