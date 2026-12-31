import { REVISIONS_KEPT } from '@textile/storage'
import { inMemoryStorage } from '@textile/storage/testing'
import { expect, it } from 'vitest'

const BOT_ID = '345678901234567890'
const HUMAN = '234567890123456789'

it('refuses a deploy token whose time ran out before it was taken', async () => {
  const storage = await inMemoryStorage()
  await storage.trustRepository(BOT_ID, { id: 'entry', repository: 'octo/bot', seal: 'sealed' })
  const use = (id: string, expiresIn: number) =>
    storage.useTrustedRepository(BOT_ID, 'entry', {
      id,
      expiresAt: new Date(Date.now() + expiresIn),
      repositoryId: '1',
      ownerId: '2',
    })

  expect(await use('late', -1_000)).toBe('spent')
  expect(await use('in-time', 60_000)).toBe('used')
  await storage.close()
})

it('lets a repository enable a workflow only while it is its own', async () => {
  const storage = await inMemoryStorage()
  const publish = (name: string, commit?: string) =>
    storage.publishWorkflow({
      botId: BOT_ID,
      name,
      source: '',
      grants: { operations: [], families: [], hosts: [] },
      events: [],
      intents: 0,
      actorId: HUMAN,
      commit,
    })
  const enable = (name: string, revision: number | null, commit?: string) =>
    storage.setEnabledRevision(
      BOT_ID,
      name,
      revision,
      HUMAN,
      new Date(),
      'github',
      undefined,
      commit,
    )

  // New, and made by the repository: its own while nobody else touches it.
  const { workflowId: own } = await publish('own', 'Octo/Bot@1')
  expect(await storage.mayEnable(own, 'octo/bot')).toBe(true)
  expect(await storage.mayEnable(own, 'octo/other')).toBe(false)
  expect(await enable('own', 1, 'octo/other@1')).toBe(false)
  expect(await enable('own', 1, 'octo/bot@1')).toBe(true)
  // Someone else's draft changes nothing while the repository's revision runs, but someone who
  // disables the workflow has the last word.
  await publish('own')
  expect(await storage.mayEnable(own, 'octo/bot')).toBe(true)
  await enable('own', null)
  expect(await storage.mayEnable(own, 'octo/bot')).toBe(false)

  // Made by a person, whose revision goes once the repository published enough after it.
  const { workflowId: theirs } = await publish('theirs')
  for (let kept = 0; kept < REVISIONS_KEPT; kept += 1) await publish('theirs', 'octo/bot@2')
  const revisions = await storage.listWorkflowRevisions(BOT_ID, 'theirs')
  expect(revisions.every(({ commit }) => commit === 'octo/bot@2')).toBe(true)
  expect(await storage.mayEnable(theirs, 'octo/bot')).toBe(false)
  await storage.close()
})
