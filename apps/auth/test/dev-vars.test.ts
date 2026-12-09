import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { unstable_getVarsForDev, unstable_readConfig } from 'wrangler'

it.each(['auth', 'web'])('loads the documented .dev.vars for apps/%s', async (app) => {
  const appDir = new URL(`../../${app}/`, import.meta.url)
  const { vars, secrets } = unstable_readConfig({
    config: fileURLToPath(new URL('wrangler.jsonc', appDir)),
  })
  const example = await readFile(new URL('.dev.vars.example', appDir), 'utf8')
  const local = Object.fromEntries(
    [...example.matchAll(/^([A-Z_]+)=/gm)].map(([, key]) => [key, `local-${key}`]),
  )
  const dir = await mkdtemp(join(tmpdir(), 'textile-dev-vars-'))
  try {
    await writeFile(
      join(dir, '.dev.vars'),
      Object.entries(local)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    )
    const bindings = unstable_getVarsForDev(
      join(dir, 'wrangler.jsonc'),
      undefined,
      vars,
      undefined,
      true,
      secrets,
    )
    expect(
      Object.fromEntries(Object.entries(bindings).map(([key, binding]) => [key, binding.value])),
    ).toEqual(local)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
