// Decides whether a push to `main` is a release, and whether its exact tree already passed CI.
//
//   gh api repos/$REPO/commits/$SHA/pulls --paginate --slurp | node release-merge.mjs $SHA $REPO
//     prints `true` when $SHA is the merge of this repository's Changesets release PR.
//   ... | node release-merge.mjs $SHA $REPO validated
//     prints and writes `validated=true` to $GITHUB_OUTPUT only when CI passed on the release PR's
//     head and tested the same tree as $SHA. Any doubt prints `validated=false`, so checks run.
//   gh api "repos/$REPO/pulls?state=closed&base=main&head=..." --paginate --slurp |
//     node release-merge.mjs $SHA $REPO newest
//     prints the merge commit of the most recently merged release PR, which production deploys
//     in place of $SHA when a newer release has merged since.
//   ... | node release-merge.mjs $DEPLOYED $REPO tags
//     prints `<app>-v<version> <commit>` for each app version a release merge up to $DEPLOYED
//     introduced and that has no tag yet. A tag already on another commit fails the run.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The branch changesets/action pushes the release PR from. */
export const releaseBranch = 'changeset-release/main'

/** The pull request workflows whose success on the release head stands in for the deploy's checks. */
export const validatingWorkflows = ['ci.yml']

const warn = (message) => process.stderr.write(`::warning::${message}\n`)

/** Only a merged release PR from this repository authorizes deploying this exact commit. */
export const isReleaseMerge = (pullRequests, context) =>
  Boolean(releasePullRequest(pullRequests, context))

const mergedRelease = (pr, repository) =>
  typeof pr.merged_at === 'string' &&
  typeof pr.merge_commit_sha === 'string' &&
  pr.base?.ref === 'main' &&
  pr.base?.repo?.full_name === repository &&
  pr.head?.ref === releaseBranch &&
  pr.head?.repo?.full_name === repository

/** The merged Changesets PR whose merge commit is `sha`. */
export const releasePullRequest = (pullRequests, { sha, repository }) =>
  pullRequests.find((pr) => pr.merge_commit_sha === sha && mergedRelease(pr, repository))

/** Merged Changesets PRs, oldest merge first. */
const releasesByMerge = (pullRequests, repository) =>
  pullRequests
    .filter((pr) => mergedRelease(pr, repository))
    .sort((a, b) => a.merged_at.localeCompare(b.merged_at))

/** The merge commit of the most recently merged Changesets PR, or undefined when there is none. */
export const newestReleaseMerge = (pullRequests, repository) =>
  releasesByMerge(pullRequests, repository).at(-1)?.merge_commit_sha

/** The apps release.yml versions, each tagged `<app>-v<version>` on the release that bumped it. */
export const releasedApps = ['auth', 'web', 'server', 'broker', 'dispatch', 'bundler']

/**
 * Untagged `[tag, commit]` pairs for every app version a release merge up to `deployed` bumped.
 * A release outside the deployed commit's history isn't live yet, even when it merged after the
 * checkout and the local clone has never seen it.
 */
function missingReleaseTags(pullRequests, { sha: deployed, repository }) {
  const git = (...args) => spawnSync('git', args, { encoding: 'utf8' })
  const version = (commit, app) => {
    const file = git('show', `${commit}:apps/${app}/package.json`)
    return file.status === 0 ? JSON.parse(file.stdout).version : undefined
  }
  const history = git('rev-list', deployed)
  if (history.status !== 0)
    throw new Error(`Cannot read the history of ${deployed}: ${history.stderr}`)
  const live = new Set(history.stdout.split('\n'))
  const tagged = new Map()
  const missing = []
  for (const { merge_commit_sha: sha } of releasesByMerge(pullRequests, repository)) {
    if (!live.has(sha)) continue
    for (const app of releasedApps) {
      const current = version(sha, app)
      if (current === undefined || current === version(`${sha}^1`, app)) continue
      const tag = `${app}-v${current}`
      if (!tagged.has(tag)) {
        const existing = git('rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`)
        if (existing.status === 0) tagged.set(tag, existing.stdout.trim())
      }
      const target = tagged.get(tag)
      if (target === undefined) {
        tagged.set(tag, sha)
        missing.push([tag, sha])
      } else if (target !== sha) {
        throw new Error(`${tag} already tags ${target}, not the release ${sha}`)
      }
    }
  }
  return missing
}

const validationRun = (workflowRuns, pullRequest, workflow) =>
  workflowRuns.find(
    (run) =>
      run.event === 'pull_request' &&
      run.path?.split('@')[0] === `.github/workflows/${workflow}` &&
      run.head_sha === pullRequest.head.sha &&
      run.head_branch === pullRequest.head.ref &&
      run.head_repository?.full_name === pullRequest.head.repo.full_name &&
      run.status === 'completed' &&
      run.conclusion === 'success',
  )

/** Every validating workflow succeeded on the exact release head, even after GitHub clears `pull_requests`. */
export const releaseValidated = (workflowRuns, pullRequest) =>
  validatingWorkflows.every((workflow) =>
    Boolean(validationRun(workflowRuns, pullRequest, workflow)),
  )

/** Reuse checks only when every successful run recorded the exact tree being released. */
function validatedRelease(pullRequests, context) {
  const { sha, repository, event, ref } = context
  if (event !== 'push' || ref !== 'refs/heads/main') return false
  const pr = releasePullRequest(pullRequests, context)
  if (!pr || !/^[a-f0-9]{40}$/.test(pr.head.sha) || !Number.isSafeInteger(pr.number)) return false
  const runs = validatingWorkflows.flatMap((workflow) => {
    const pages = JSON.parse(
      execFileSync(
        'gh',
        [
          'api',
          `repos/${repository}/actions/workflows/${workflow}/runs?event=pull_request&head_sha=${pr.head.sha}&status=success&per_page=100`,
          '--paginate',
          '--slurp',
        ],
        { encoding: 'utf8' },
      ),
    )
    return pages.flatMap((page) => page.workflow_runs)
  })
  if (!releaseValidated(runs, pr)) return false
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  // Squash merges and branch deletion can leave the tested head outside the checkout's history.
  git('fetch', '--no-tags', 'origin', `refs/pull/${pr.number}/head`)
  const releaseTree = git('rev-parse', `${sha}^{tree}`)
  if (releaseTree !== git('rev-parse', `${pr.head.sha}^{tree}`)) {
    warn('Release tree differs from the validated PR; running checks.')
    return false
  }
  const directory = mkdtempSync(join(tmpdir(), 'textile-release-check-trees-'))
  try {
    for (const workflow of validatingWorkflows) {
      const run = validationRun(runs, pr, workflow)
      const destination = join(directory, workflow)
      execFileSync(
        'gh',
        [
          'run',
          'download',
          String(run.id),
          '--repo',
          repository,
          '--name',
          'release-check-tree',
          '--dir',
          destination,
        ],
        { stdio: 'pipe' },
      )
      // PR runs check out a synthetic merge, not the head in the run's API metadata.
      const testedTree = readFileSync(join(destination, 'release-check-tree.txt'), 'utf8').trim()
      if (testedTree !== releaseTree) {
        warn(`${workflow} tested a different tree; running checks.`)
        return false
      }
    }
    return true
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sha, repository, mode] = process.argv.slice(2)
  if (!sha || !repository) throw new Error('release-merge needs a commit SHA and repository')
  if (mode === 'validated') {
    const env = process.env
    let validated = false
    try {
      validated = validatedRelease(JSON.parse(readFileSync(0, 'utf8')).flat(), {
        sha,
        repository,
        event: env.GITHUB_EVENT_NAME,
        ref: env.GITHUB_REF,
      })
    } catch (cause) {
      warn(`Unable to reuse release PR checks; running checks. ${cause.message}`)
    }
    const output = `validated=${validated}\n`
    process.stdout.write(output)
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, output)
  } else if (mode === 'newest') {
    const pages = JSON.parse(readFileSync(0, 'utf8'))
    const newest = newestReleaseMerge(pages.flat(), repository)
    if (!newest) {
      process.stderr.write(`::error::No merged release pull request found for ${sha}.\n`)
      process.exitCode = 1
    } else {
      if (newest !== sha)
        process.stderr.write(
          `::notice::${newest} merged after ${sha}, so production gets ${newest}, which contains it.\n`,
        )
      process.stdout.write(`${newest}\n`)
    }
  } else if (mode === 'tags') {
    const pages = JSON.parse(readFileSync(0, 'utf8'))
    try {
      for (const [tag, commit] of missingReleaseTags(pages.flat(), { sha, repository }))
        process.stdout.write(`${tag} ${commit}\n`)
    } catch (cause) {
      process.stderr.write(`::error::${cause.message}\n`)
      process.exitCode = 1
    }
  } else {
    if (mode) throw new Error(`Unknown release-merge mode: ${mode}`)
    const pages = JSON.parse(readFileSync(0, 'utf8'))
    process.stdout.write(`${isReleaseMerge(pages.flat(), { sha, repository })}\n`)
  }
}
