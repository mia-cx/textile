/**
 * What a revision may do, as it was sealed when it was published. Storage keeps the seal without the
 * key, so this Worker runs and uploads what the seal says, not what storage's columns say. The bot's
 * `Bot` object holds the key and opens it. See apps/docs/research/revision-seals.md.
 */
import {
  type ActivityFile,
  type EnabledRevision,
  type RevisionTerms,
  sealContext,
  termsOf,
  type WorkflowRevision,
} from '@textile/storage'
import { botOf, type Env } from './run.ts'

/** A revision that isn't run or uploaded, and what its owner can do about it. */
export class RevisionRefused extends Error {
  override name = 'RevisionRefused'
}

/** What of a stored revision its terms are checked against. */
type Stored = Pick<
  WorkflowRevision,
  'botId' | 'workflowId' | 'name' | 'revision' | 'seal' | 'grants' | 'secrets' | 'database'
>
type Allowed = Pick<RevisionTerms, 'grants' | 'secrets' | 'database'>

/** The terms this isolate has seen opened, by revision and seal, which never change. */
const opened = new Map<string, RevisionTerms>()
const OPENED_KEPT = 1_000

/** The terms in the revision's seal, or undefined for one from before revisions were sealed. */
const sealedTerms = async (env: Env, revision: Stored): Promise<RevisionTerms | undefined> => {
  const { botId, workflowId, name, revision: number, seal } = revision
  if (seal === null) {
    if (env.SEALED_REVISIONS_ONLY !== 'on') return undefined
    throw new RevisionRefused(
      `Revision ${number} of workflow ${name} was published before Textile sealed revisions. Publish the workflow again.`,
    )
  }
  const key = `${sealContext(revision)}:${seal}`
  const known = opened.get(key)
  if (known !== undefined) return known
  const terms = await botOf(env, botId).openTerms(botId, workflowId, number, seal)
  if (terms === undefined) {
    throw new RevisionRefused(
      `Revision ${number} of workflow ${name} isn't as it was published. Publish the workflow again.`,
    )
  }
  if (opened.size >= OPENED_KEPT) opened.clear()
  opened.set(key, terms)
  return terms
}

const CHECKED = Symbol('checked')

/**
 * An enabled revision whose grants, secrets, and use of the database are the ones it may run with.
 * Only `checkRevision` makes one, and running and recording take nothing else, so neither can go by
 * what storage's columns say.
 */
export interface CheckedRevision extends EnabledRevision {
  readonly [CHECKED]: true
  /** Why it may not run. It then has no grants, secrets, or database. */
  readonly refused?: string
}

const NOTHING = {
  grants: { operations: [], families: [], hosts: [], agents: [] },
  secrets: [],
  database: false,
} satisfies Allowed

/** The revision `stored` with the terms it was sealed with, to run and record. */
export const checkRevision = async (
  env: Env,
  stored: EnabledRevision,
): Promise<CheckedRevision> => {
  try {
    const { grants, secrets, database } = (await sealedTerms(env, stored)) ?? stored
    return { ...stored, grants, secrets, database, [CHECKED]: true }
  } catch (error) {
    if (!(error instanceof RevisionRefused)) throw error
    return { ...stored, ...NOTHING, refused: error.message, [CHECKED]: true }
  }
}

/**
 * What the revision may do, once its code and Activity `files` are the ones it was sealed with.
 * Throws `RevisionRefused` for one that may not be uploaded.
 */
export const checkedTerms = async (
  env: Env,
  revision: WorkflowRevision,
  files: ReadonlyArray<ActivityFile>,
): Promise<Allowed> => {
  const sealed = await sealedTerms(env, revision)
  if (sealed === undefined) return revision
  const { code, activity } = termsOf(revision, files)
  if (sealed.code === code && sealed.activity === activity) return sealed
  throw new RevisionRefused(
    `The code of revision ${revision.revision} of workflow ${revision.name} isn't as it was published. Publish the workflow again.`,
  )
}
