import type { DeployLimit, TrustedRepository } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentBroker } from '../src/broker.ts'
import { createRepositories } from '../src/repositories.ts'

/** What each check of a GitHub token costs GitHub and the bot's broker; deploys.test.ts has the rest. */
const GITHUB = 'https://token.actions.githubusercontent.com'
const ORIGIN = 'https://textile.test'
const BOT = '345678901234567890'
const OWNER = '234567890123456789'
const LIMIT: DeployLimit = {
  grants: { families: [], operations: [], hosts: [], agents: [] },
  secrets: [],
  database: false,
  public: false,
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const setUp = async () => {
  const storage = await inMemoryStorage()
  const github = await generateKeyPair('RS256')
  const keys = { keys: [{ ...(await exportJWK(github.publicKey)), kid: 'github', alg: 'RS256' }] }
  /** Reads of GitHub's keys. */
  const readKeys = vi.fn(async () => Response.json(keys))
  const { fetch } = globalThis
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    new URL(input instanceof Request ? input.url : input).origin === GITHUB
      ? readKeys()
      : fetch(input, init),
  )
  const openRepository = vi.fn(
    async (_botId: string, _id: string, seal: string): Promise<TrustedRepository> =>
      JSON.parse(seal),
  )
  const bot = {
    openRepository,
    sealRepository: async (_botId: string, _id: string, trusted: TrustedRepository) =>
      JSON.stringify(trusted),
    readApplication: async () => ({ ok: true, value: { id: BOT, owner: { id: OWNER } } }),
  }
  /** Whether Textile lets in who trusted the repository. */
  const allowed = vi.fn(async (_userId: string) => true)
  const repositories = createRepositories({
    publicBaseUrl: ORIGIN,
    bots: { idFromName: String, get: () => bot } as unknown as DurableObjectNamespace<AgentBroker>,
    storage: async () => storage,
    allowed,
    refusals: { limit: async () => ({ success: true }) },
    log: () => {},
  })
  const deploy = async (repository: string) => {
    const token = await new SignJWT({
      jti: crypto.randomUUID(),
      event_name: 'push',
      ref: 'refs/heads/main',
      repository,
      repository_id: '1',
      repository_owner_id: '2',
      sha: 'c0ffee',
      workflow_ref: `${repository}/.github/workflows/deploy.yml@refs/heads/main`,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'github' })
      .setIssuer(GITHUB)
      .setAudience(`${ORIGIN}/bots/${BOT}`)
      .setNotBefore('0s')
      .setExpirationTime('5m')
      .sign(github.privateKey)
    const headers = { authorization: `Bearer ${token}` }
    const run = await repositories.admit(new Request(`${ORIGIN}/mcp`, { headers }))
    return run !== undefined && 'refused' in run ? run.refused.status : run?.repository
  }
  return { storage, repositories, readKeys, openRepository, allowed, deploy }
}

it('stops deploys once who trusted the repository loses access, but not for good while that can’t be read', async () => {
  const { storage, repositories, allowed, deploy } = await setUp()
  const place = { repository: 'octo/bot', branch: 'main', workflow: 'deploy.yml', limit: LIMIT }
  await repositories.trust(BOT, OWNER, place)
  allowed.mockResolvedValueOnce(false)
  expect(await deploy('octo/bot')).toBe(403)
  allowed.mockRejectedValueOnce(new Error('storage is down'))
  expect(await deploy('octo/bot')).toBe(503)
  expect(await deploy('octo/bot')).toBe('octo/bot')
  await storage.close()
})

it('opens only the entries of the repository a token names', async () => {
  const { storage, repositories, openRepository, deploy } = await setUp()
  for (const repository of ['Octo/Bot', 'octo/other']) {
    const place = { repository, branch: 'main', workflow: 'deploy.yml', limit: LIMIT }
    expect(await repositories.trust(BOT, OWNER, place)).toBeUndefined()
  }
  openRepository.mockClear()

  expect(await deploy('mallory/bot')).toBe(403)
  expect(openRepository).not.toHaveBeenCalled()
  // GitHub's names ignore case.
  expect(await deploy('octo/bot')).toBe('octo/bot')
  expect(openRepository).toHaveBeenCalledTimes(1)
  await storage.close()
})

it('asks GitHub for its keys again only some seconds after it failed to answer', async () => {
  const { storage, readKeys, deploy } = await setUp()
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
  readKeys.mockImplementation(async () => new Response(null, { status: 500 }))
  expect(await deploy('octo/bot')).toBe(503)
  expect(await deploy('octo/bot')).toBe(503)
  expect(readKeys).toHaveBeenCalledTimes(1)

  vi.setSystemTime(Date.now() + 6_000)
  expect(await deploy('octo/bot')).toBe(503)
  expect(readKeys).toHaveBeenCalledTimes(2)
  await storage.close()
})
