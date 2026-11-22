import { expect, it, vi } from 'vitest'

// The first build fails, as when esbuild's service crashes, and the rest succeed.
vi.mock('esbuild', async (original) => {
  const esbuild = await original<typeof import('esbuild')>()
  let failed = false
  return {
    ...esbuild,
    build: ((options) => {
      if (failed) return esbuild.build(options)
      failed = true
      return Promise.reject(new Error('The esbuild service stopped.'))
    }) as typeof esbuild.build,
  }
})

const { withRuntime } = await import('../src/bundle.ts')

it('builds the runtime again after a build that failed', async () => {
  await expect(withRuntime('')).rejects.toThrow('The esbuild service stopped.')
  expect((await withRuntime('')).map(({ name }) => name)).toEqual([
    'entry.js',
    'discord.js',
    'textile',
    'script.js',
  ])
})
