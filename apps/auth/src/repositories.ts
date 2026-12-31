/**
 * Deploys from GitHub Actions: which repositories a bot trusts, and what a workflow run may do that
 * proves, with a token GitHub signs, to be one of theirs. People trust and remove repositories on the
 * dashboard; a run lists, publishes, and enables workflows, within the most its repository may ask
 * for. apps/docs/research/github-deploys.md has the design.
 */
import type {
  DeployLimit,
  RepositoryToken,
  RevisionTerms,
  Storage,
  TrustedRepository,
} from '@textile/storage'
import { REPOSITORIES_KEPT } from '@textile/storage'
import { createRemoteJWKSet, decodeJwt, errors, type JWTPayload, jwtVerify } from 'jose'
import { notManaging, type Refused } from './acting.ts'
import { type AgentBroker, botOf } from './broker.ts'

const ISSUER = 'https://token.actions.githubusercontent.com'
const KEYS = new URL(`${ISSUER}/.well-known/jwks`)
const HOUR_MS = 60 * 60 * 1000
/** How often a token signed with an unknown key may have GitHub's keys read again. */
const KEYS_COOLDOWN_MS = 60 * 1000
const CLOCK_SKEW_SECONDS = 30
/** How long a repository stays trusted without a deploy, whose first one pins its numeric IDs. */
const UNUSED_MS = 7 * 24 * HOUR_MS
/**
 * The events a deploy may run on, which both take write access to the repository. Others, such as
 * `pull_request_target`, run on the default branch too, but strangers set them off.
 */
const EVENTS = ['push', 'workflow_dispatch']

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/
/** What git allows in a branch name and a workflow run can name, on one line. */
const BRANCH = /^[^\s~^:?*[\\\p{Cc}]{1,255}$/u
const WORKFLOW_FILE = /^[A-Za-z0-9._-]+\.ya?ml$/
const APPLICATION_ID = /^\d{17,20}$/

/** A workflow run let in as a trusted repository's, for one request. */
export interface RepositoryRun {
  readonly botId: string
  /** Who trusted the repository, as whom it acts. */
  readonly actorId: string
  /** `owner/name`, as GitHub spells it. */
  readonly repository: string
  /** The commit it runs for, as `owner/name@sha`. */
  readonly commit: string
  readonly limit: DeployLimit
}

/** A trusted repository as the dashboard shows it. */
export interface ShownRepository extends TrustedRepository {
  readonly id: string
  readonly addedAt: Date
  readonly lastUsedAt: Date | null
  /** Nothing deployed from it in time, so it has to be trusted again. */
  readonly lapsed: boolean
}

export interface Repositories {
  /**
   * The run whose GitHub token `request` brings, or why it's refused. Undefined for a request that
   * brings no GitHub token.
   */
  readonly admit: (
    request: Request,
  ) => Promise<RepositoryRun | { readonly refused: Refused } | undefined>
  readonly list: (botId: string) => Promise<ReadonlyArray<ShownRepository>>
  /** Trust `asked`, as `actorId`. Resolves to why it was refused, or undefined once done. */
  readonly trust: (
    botId: string,
    actorId: string,
    asked: Omit<TrustedRepository, 'addedBy'>,
  ) => Promise<string | undefined>
  /** Stop trusting entry `id`, as `actorId`. False when there's none. */
  readonly remove: (botId: string, actorId: string, id: string) => Promise<boolean>
}

const refused = (status: number, error: string, message: string, retryAfter?: number) => ({
  refused: { status, error, message, ...(retryAfter === undefined ? {} : { retryAfter }) },
})

const NO_LONGER_TRUSTED = refused(
  403,
  'repository_not_trusted',
  'The person who trusted this repository no longer manages the bot on Textile. Someone who does can trust it again.',
)

/** The claims of a GitHub token read here, all of them strings. */
const CLAIMS = [
  'event_name',
  'jti',
  'ref',
  'repository',
  'repository_id',
  'repository_owner_id',
  'sha',
  'workflow_ref',
] as const
type Claims = Readonly<Record<(typeof CLAIMS)[number], string>> & { readonly exp: number }

const isClaims = (payload: JWTPayload): payload is JWTPayload & Claims =>
  typeof payload.exp === 'number' && CLAIMS.every((name) => typeof payload[name] === 'string')

/** Failures to read GitHub's keys, which say nothing about the token. */
const KEYS_UNREAD = ['ERR_JOSE_GENERIC', 'ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID']

/** The GitHub token `request` brings, before anything about it is checked. */
const githubTokenOf = (request: Request) => {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]
  // A signed token has three parts. Textile's own are encrypted, and have five.
  if (token?.split('.').length !== 3) return undefined
  try {
    const { iss, aud } = decodeJwt(token)
    return iss === ISSUER ? { token, audience: aud } : undefined
  } catch {
    return undefined
  }
}

/** What a revision asks for past `limit`, a line for each kind. */
export const beyond = (
  { grants, secrets, database }: Pick<RevisionTerms, 'grants' | 'secrets' | 'database'>,
  limit: DeployLimit,
): ReadonlyArray<string> => {
  const past = (kind: string, asked: ReadonlyArray<string>, most: ReadonlyArray<string>) => {
    const more = asked.filter((name) => !most.includes(name))
    return more.length === 0 ? [] : [`${kind}: ${more.join(', ')}`]
  }
  return [
    ...past('families', grants.families, limit.grants.families),
    ...past('operations', grants.operations, limit.grants.operations),
    ...past('hosts', grants.hosts, limit.grants.hosts),
    ...past('agents', grants.agents, limit.grants.agents),
    ...past('secrets', secrets, limit.secrets),
    ...(database && !limit.database ? ["the bot's database"] : []),
  ]
}

/** Whether `claims` are a run of `trusted`'s workflow file on its branch. */
const matches = (trusted: TrustedRepository, claims: Claims) => {
  const ref = `refs/heads/${trusted.branch}`
  return (
    claims.repository.toLowerCase() === trusted.repository.toLowerCase() &&
    claims.ref === ref &&
    claims.workflow_ref ===
      `${claims.repository}/.github/workflows/${trusted.workflow}@${claims.ref}`
  )
}

const mistakeIn = ({ repository, branch, workflow }: Omit<TrustedRepository, 'addedBy'>) => {
  if (!REPOSITORY.test(repository)) return 'Name the repository as owner/name.'
  if (!BRANCH.test(branch)) return 'Name one branch, such as main.'
  if (!WORKFLOW_FILE.test(workflow))
    return 'Name the workflow file in .github/workflows, such as deploy.yml.'
  return undefined
}

export const createRepositories = ({
  publicBaseUrl,
  bots,
  storage,
  allowed,
  log,
}: {
  /** This Textile's origin, which a token's audience names, so one for staging counts nowhere else. */
  readonly publicBaseUrl: string
  readonly bots: DurableObjectNamespace<AgentBroker>
  readonly storage: () => Promise<
    Pick<
      Storage,
      | 'recordChange'
      | 'trustRepository'
      | 'trustedRepositories'
      | 'untrustRepository'
      | 'useTrustedRepository'
    >
  >
  /** Whether Textile lets a person in. */
  readonly allowed: (userId: string) => boolean
  /** Operator-facing. Never receives a token. */
  readonly log: (message: string) => void
}): Repositories => {
  /** GitHub's signing keys, read on first use. */
  const keys = createRemoteJWKSet(KEYS, {
    cacheMaxAge: HOUR_MS,
    cooldownDuration: KEYS_COOLDOWN_MS,
  })
  const audienceOf = (botId: string) => `${new URL(publicBaseUrl).origin}/bots/${botId}`

  /** The bot a token's audience names, if it's for this Textile. */
  const botNamedBy = (audience: unknown) => {
    const botId = typeof audience === 'string' ? (audience.split('/').at(-1) ?? '') : ''
    return APPLICATION_ID.test(botId) && audience === audienceOf(botId) ? botId : undefined
  }

  /** What GitHub signed in `token`, or why it doesn't count. */
  const verify = async (token: string, botId: string) => {
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        issuer: ISSUER,
        audience: audienceOf(botId),
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ['exp', 'nbf', ...CLAIMS],
      })
      return isClaims(payload) ? payload : undefined
    } catch (error) {
      if (error instanceof errors.JOSEError && !KEYS_UNREAD.includes(error.code)) return undefined
      throw error
    }
  }

  /** The bot's trusted repositories, and the IDs of those whose seal doesn't open. */
  const opened = async (botId: string) => {
    const stored = await (await storage()).trustedRepositories(botId)
    const entries = await Promise.all(
      stored.map(async (entry) => ({
        ...entry,
        trusted: await botOf(bots, botId).openRepository(botId, entry.id, entry.seal),
        lapsed: entry.pinned === null && Date.now() - entry.addedAt.getTime() > UNUSED_MS,
      })),
    )
    return {
      usable: entries.flatMap(({ trusted, ...entry }) =>
        trusted === undefined ? [] : [{ ...entry, trusted }],
      ),
      unusable: entries.filter(({ trusted }) => trusted === undefined).map(({ id }) => id),
    }
  }

  const letIn = async (token: string, botId: string) => {
    const claims = await verify(token, botId)
    if (claims === undefined) {
      return refused(401, 'invalid_token', "GitHub's token has expired or isn't valid. Try again.")
    }
    if (!EVENTS.includes(claims.event_name)) {
      return refused(
        403,
        'event_refused',
        `A deploy runs on ${EVENTS.join(' or ')}, not on ${claims.event_name}, which people without write access can set off.`,
      )
    }
    const { usable } = await opened(botId)
    const entry = usable.find(({ trusted }) => matches(trusted, claims))
    const pinned = entry?.pinned
    const renamed =
      pinned != null &&
      (pinned.repositoryId !== claims.repository_id ||
        pinned.ownerId !== claims.repository_owner_id)
    if (entry === undefined || entry.lapsed || renamed) {
      return refused(
        403,
        'repository_not_trusted',
        `This bot doesn't trust ${claims.workflow_ref} to deploy. Someone who manages it can trust the repository, with this branch and workflow file, on ${new URL(publicBaseUrl).origin}/dashboard/${botId}/deploys.`,
      )
    }
    const { addedBy, limit } = entry.trusted
    const ended = allowed(addedBy) ? await notManaging(bots, botId, addedBy) : NO_LONGER_TRUSTED
    if (ended !== undefined) {
      return ended.refused.error === 'not_bot_manager' ? NO_LONGER_TRUSTED : ended
    }
    // Last, so only a token that would otherwise count is stored as used.
    const spending: RepositoryToken = {
      id: claims.jti,
      expiresAt: new Date((claims.exp + CLOCK_SKEW_SECONDS) * 1000),
      repositoryId: claims.repository_id,
      ownerId: claims.repository_owner_id,
    }
    const used = await (await storage()).useTrustedRepository(botId, entry.id, spending)
    if (used !== 'used') {
      return used === 'spent'
        ? refused(
            401,
            'token_used',
            "GitHub's token was used before. Each request takes a new one.",
          )
        : refused(403, 'repository_not_trusted', 'This bot no longer trusts this repository.')
    }
    return {
      botId,
      actorId: addedBy,
      repository: claims.repository,
      commit: `${claims.repository}@${claims.sha}`,
      limit,
    }
  }

  return {
    admit: async (request) => {
      const brought = githubTokenOf(request)
      if (brought === undefined) return undefined
      const botId = botNamedBy(brought.audience)
      if (botId === undefined) {
        return refused(401, 'invalid_token', "GitHub's token was made for something else.")
      }
      return letIn(brought.token, botId).catch((error: unknown) => {
        log(`A deploy to bot ${botId} from GitHub couldn't be checked: ${String(error)}`)
        return refused(
          503,
          'temporarily_unavailable',
          "The deploy couldn't be checked. Try again.",
          5,
        )
      })
    },

    list: async (botId) =>
      (await opened(botId)).usable.map(({ id, trusted, addedAt, lastUsedAt, lapsed }) => ({
        id,
        ...trusted,
        addedAt,
        lastUsedAt,
        lapsed,
      })),

    trust: async (botId, actorId, asked) => {
      const mistake = mistakeIn(asked)
      if (mistake !== undefined) return mistake
      const { repository, branch, workflow, limit } = asked
      const id = crypto.randomUUID()
      const seal = await botOf(bots, botId).sealRepository(botId, id, {
        repository,
        branch,
        workflow,
        limit,
        addedBy: actorId,
      })
      const stored = await storage()
      // Trusting the same place again replaces it, as to change what it may ask for.
      // One whose seal no longer opens, as after its key changed, goes too: nobody can use or see it.
      const { usable, unusable } = await opened(botId)
      const same = usable.filter(
        ({ trusted }) =>
          trusted.repository.toLowerCase() === repository.toLowerCase() &&
          trusted.branch === branch &&
          trusted.workflow === workflow,
      )
      for (const replaced of [...unusable, ...same.map((entry) => entry.id)]) {
        await stored.untrustRepository(botId, replaced)
      }
      if (!(await stored.trustRepository(botId, id, seal))) {
        return `A bot trusts at most ${REPOSITORIES_KEPT} repositories. Remove one first.`
      }
      await stored.recordChange(botId, {
        workflowName: null,
        action: 'trust-repository',
        subject: `${repository}, branch ${branch}, ${workflow}`,
        actorId,
        via: 'dashboard',
      })
      return undefined
    },

    remove: async (botId, actorId, id) => {
      const found = (await opened(botId)).usable.find((entry) => entry.id === id)
      const stored = await storage()
      if (!(await stored.untrustRepository(botId, id))) return false
      await stored.recordChange(botId, {
        workflowName: null,
        action: 'untrust-repository',
        subject: found?.trusted.repository ?? null,
        actorId,
        via: 'dashboard',
      })
      return true
    },
  }
}
