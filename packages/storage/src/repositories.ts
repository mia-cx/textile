// The GitHub repositories a bot trusts to deploy from Actions, and the most each may ask for.
// apps/docs/research/github-deploys.md has the design.
import type { WorkflowGrants } from './index.ts'

/** The most a trusted repository's workflows may ask for. A revision past it waits for a person. */
export interface DeployLimit {
  readonly grants: WorkflowGrants
  /** The names of the bot's secrets they may read. */
  readonly secrets: ReadonlyArray<string>
  /** Whether they may use the bot's database. */
  readonly database: boolean
  /** Whether they may answer the public, through an HTTP route or a Discord Activity. */
  readonly public: boolean
}

/** What a person trusted, sealed as they did, so that storage keeps it but can't change it. */
export interface TrustedRepository {
  /** `owner/name`, as the person typed it. GitHub's names ignore case. */
  readonly repository: string
  /** The one branch it deploys from. */
  readonly branch: string
  /** The file in `.github/workflows/` that deploys, such as `deploy.yml`. */
  readonly workflow: string
  readonly limit: DeployLimit
  /** The Discord user ID of the person who trusts it, whose access to the bot it lives by. */
  readonly addedBy: string
}

/** A trusted repository as stored. */
export interface StoredRepository {
  readonly id: string
  readonly seal: string
  readonly addedAt: Date
  /** GitHub's numeric IDs, pinned by its first deploy; null before it. */
  readonly pinned: { readonly repositoryId: string; readonly ownerId: string } | null
  readonly lastUsedAt: Date | null
}

/** A deploy's token from GitHub, once everything else about it was checked. */
export interface RepositoryToken {
  /** Its `jti`. */
  readonly id: string
  readonly expiresAt: Date
  readonly repositoryId: string
  readonly ownerId: string
}

/** The repository in `commit`, `owner/name@sha`, in lower case, as GitHub's names ignore case. */
export const repositoryOf = (commit: string) => commit.slice(0, commit.indexOf('@')).toLowerCase()

/** How many repositories a bot trusts at most. */
export const REPOSITORIES_KEPT = 10

/** The authenticated data of a trusted repository's seal, which opens for no other bot or entry. */
export const repositoryContext = (botId: string, id: string) => `repository:${botId}:${id}`
