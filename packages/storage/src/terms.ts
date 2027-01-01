// What a published revision is and may do, sealed as it is published so that storage keeps it but
// can't change it. Workers-safe: bot hosts and the broker seal it, and the dispatch Worker checks it.
import { createHash } from 'node:crypto'
import type { ActivityFile, WorkflowGrants, WorkflowRevision } from './index.ts'

/** A revision's terms: which code it is, and what that code may do. */
export interface RevisionTerms {
  /** The SHA-256 of its bundle, or of its source when it was stored without one. */
  readonly code: string
  /** The SHA-256 of its Activity's files, or null when it carries none. */
  readonly activity: string | null
  readonly grants: WorkflowGrants
  /** The names of the bot's secrets its runs may read. */
  readonly secrets: ReadonlyArray<string>
  /** Whether its runs use the bot's database. */
  readonly database: boolean
}

/** The revision terms are for. A seal opens for no other. */
export type SealedFor = Pick<WorkflowRevision, 'botId' | 'workflowId' | 'revision'>

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** The terms of a revision whose Activity carries `files`. */
export const termsOf = (
  {
    bundle,
    source,
    grants,
    secrets,
    database,
  }: Pick<WorkflowRevision, 'bundle' | 'source' | 'grants' | 'secrets' | 'database'>,
  files: ReadonlyArray<ActivityFile>,
): RevisionTerms => ({
  // Named by kind, so a source never passes for a bundle.
  code: sha256(typeof bundle === 'string' ? `bundle:${bundle}` : `source:${source}`),
  activity:
    files.length === 0
      ? null
      : sha256(
          JSON.stringify(files.map(({ path, contentType, base64 }) => [path, contentType, base64])),
        ),
  grants,
  secrets,
  database,
})

/** The authenticated data of a revision's seal. No secret's or token's context starts like it. */
export const sealContext = ({ botId, workflowId, revision }: SealedFor) =>
  `revision:${botId}:${workflowId}:${revision}`
