import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  isReleaseMerge,
  newestReleaseMerge,
  releasedApps,
  releaseValidated,
} from './release-merge.mjs'

const workflow = (name) =>
  readFileSync(new URL(`../workflows/${name}.yml`, import.meta.url), 'utf8')
const job = (source, name) =>
  source.match(new RegExp(`\n  ${name}:\n([\\s\\S]*?)(?=\n  [\\w-]+:\n|$)`))?.[1] ?? ''
const step = (source, name) =>
  source.match(new RegExp(`- name: ${name}\n([\\s\\S]*?)(?=\n {6}(?:#|- )|$)`))?.[1] ?? ''

test('production deploys storage, then each Worker after those it binds, and only checked code', () => {
  const deploy = workflow('deploy')
  const cloudflare = job(deploy, 'cloudflare')
  const order = [
    'Check D1 access',
    'Build deployment artifacts',
    'Wait for the server image',
    'Apply storage database migrations',
    'Deploy the storage Worker',
    'Deploy the bundling Worker',
    'Deploy the broker',
    'Deploy the dispatch Worker',
    'Apply waitlist database migrations',
    'Deploy central',
    'Deploy the site',
  ]
  const positions = order.map((name) => cloudflare.indexOf(`- name: ${name}\n`))
  assert.ok(
    positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])),
    `deploy steps out of order: ${positions}`,
  )
  for (const name of order) assert.doesNotMatch(step(cloudflare, name), /\bif:/, name)
  for (const [name, directory, database] of [
    ['Apply storage database migrations', 'packages/storage', 'textile-storage'],
    ['Apply waitlist database migrations', 'apps/auth', 'textile-waitlist'],
  ]) {
    const command = `pnpm --dir ${directory} exec wrangler d1 migrations`
    assert.ok(
      step(cloudflare, name).includes(`${command} apply ${database} --remote --env production`),
      name,
    )
  }
  // Until the server image exists, Wrangler only reads both databases, so a missing database or
  // image stops the release with nothing changed.
  const untilImage = cloudflare.slice(0, cloudflare.indexOf('- name: Wait for the server image\n'))
  assert.deepEqual(
    [...untilImage.matchAll(/ wrangler (.*)$/gm)].map(([, command]) => command),
    ['textile-storage', 'textile-waitlist'].map(
      (database) => `d1 execute ${database} --remote --env production --command 'SELECT 1'`,
    ),
  )
  for (const [name, directory] of [
    ['Deploy the storage Worker', 'packages/storage'],
    ['Deploy the bundling Worker', 'apps/bundler'],
    ['Deploy the broker', 'apps/broker'],
    ['Deploy the dispatch Worker', 'apps/dispatch'],
    ['Deploy central', 'apps/auth'],
    ['Deploy the site', 'apps/web'],
  ]) {
    assert.ok(step(cloudflare, name).includes(`working-directory: ${directory}\n`), name)
    assert.match(step(cloudflare, name), /wrangler deploy --env production/)
  }
  assert.match(cloudflare, /CLOUDFLARE_ACCOUNT_ID: 492214885e7a580ccc1d141dfdb4dc5f/)
  // The release is resolved and checked in the job that deploys its Workers, so a re-run of that job
  // can never reuse a stale target or skip the checks of what it now ships.
  assert.deepEqual(
    [...deploy.slice(deploy.indexOf('\njobs:\n')).matchAll(/\n {2}([\w-]+):\n/g)].map(
      ([, id]) => id,
    ),
    ['cloudflare', 'gke'],
  )
  const before = [
    'Resolve the release to deploy',
    'Check out the release',
    'Install dependencies',
    'Check code',
    'Check D1 access',
  ].map((name) => cloudflare.indexOf(`- name: ${name}\n`))
  assert.ok(
    before.every((position, i) => position >= 0 && (i === 0 || position > before[i - 1])),
    `checks out of order: ${before}`,
  )
  // Only Wrangler sees the production token: never the checks, the build, or job-level env.
  const tokenSteps = cloudflare
    .split('\n      - name: ')
    .slice(1)
    .filter((body) => body.includes('secrets.CLOUDFLARE_API_TOKEN'))
    .map((body) => body.slice(0, body.indexOf('\n')))
  assert.deepEqual(
    tokenSteps,
    order.filter(
      (name) => !['Build deployment artifacts', 'Wait for the server image'].includes(name),
    ),
  )
  assert.equal(deploy.match(/secrets\.CLOUDFLARE_API_TOKEN/g).length, tokenSteps.length)
  const checkCode = step(cloudflare, 'Check code')
  assert.match(checkCode, /if: steps.target.outputs.checked != 'true'/)
  assert.match(checkCode, /pnpm check\n\s+pnpm spec:check/)
})

test('production waits for the release image before anything changes, and pins its digest', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'textile-release-image-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const command = (name, body) =>
    writeFileSync(join(directory, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  // CI's run is `completed`, and the image published, from the Nth look on.
  command('gh', '[ "$(cat looks)" -ge "$CI_DONE" ] && echo completed || echo in_progress')
  command(
    'docker',
    `looks=$(cat looks)
[ -n "$REGISTRY_DOWN" ] && { echo "ERROR: 503 Service Unavailable" >&2; exit 1; }
[ "$looks" -ge "$PUBLISHED" ] || { echo "ERROR: $4: not found" >&2; exit 1; }
printf '{"digest":"sha256:%s"}\\n' "$(printf %s "$4" | sha256sum | cut -c1-64)"`,
  )
  command('sleep', 'echo $(($(cat looks) + 1)) > looks')
  const cloudflare = job(workflow('deploy'), 'cloudflare')
  const sha = 'a'.repeat(40)
  const wait = (env) => {
    writeFileSync(join(directory, 'looks'), '0')
    const result = runStep(step(cloudflare, 'Wait for the server image'), directory, {
      RELEASE_SHA: sha,
      CI_DONE: '999',
      PUBLISHED: '999',
      ...env,
    })
    return { ...result, looks: Number(readFileSync(join(directory, 'looks'), 'utf8')) }
  }
  const image = 'ghcr.io/mia-cx/textile/server'
  const digest = createHash('sha256').update(`${image}:sha-${sha}`).digest('hex')
  const pinned = `server=${image}@sha256:${digest}\n`

  // Published already, as for a retry, or while this waits for CI to build it.
  for (const looks of [0, 3]) {
    const found = wait({ PUBLISHED: String(looks) })
    assert.equal(found.status, 0, found.stderr)
    assert.equal(found.output, pinned)
    assert.equal(found.looks, looks)
  }
  // CI finished without it, so waiting longer is pointless.
  const failed = wait({ CI_DONE: '2' })
  assert.equal(failed.status, 1)
  assert.equal(failed.output, '')
  assert.equal(failed.looks, 2)
  assert.match(failed.stdout, /::error::CI finished without publishing/)
  // A registry outage is not a missing image: it keeps trying, then fails.
  const down = wait({ CI_DONE: '0', REGISTRY_DOWN: 'true' })
  assert.equal(down.status, 1)
  assert.equal(down.output, '')
  assert.equal(down.looks, 60)
})

test("production's bot hosts deploy after its Workers, from the same attempt and release", (t) => {
  const deploy = workflow('deploy')
  const gke = job(deploy, 'gke')
  assert.match(gke, /\n {4}needs: cloudflare\n/)
  const order = [
    'Check the Workers deployed in this attempt',
    'Check out the release',
    'Sign in to Google Cloud',
    'Set up gcloud',
    'Get cluster credentials',
    'Apply the manifests',
    'Wait for the rollouts',
  ]
  const positions = order.map((name) => gke.indexOf(`- name: ${name}\n`))
  assert.ok(
    positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])),
    `GKE steps out of order: ${positions}`,
  )

  // Re-running only this job keeps the outputs of an earlier attempt's `cloudflare`, whose release
  // may no longer be the one the Workers run.
  const directory = mkdtempSync(join(tmpdir(), 'textile-release-attempt-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  assert.match(job(deploy, 'cloudflare'), /\n {6}attempt: \$\{\{ github.run_attempt \}\}\n/)
  const attempt = (workers, own) =>
    runStep(step(gke, order[0]), directory, { WORKERS_ATTEMPT: workers, GITHUB_RUN_ATTEMPT: own })
  assert.equal(attempt('2', '2').status, 0)
  assert.equal(attempt('1', '2').status, 1)

  assert.match(
    step(gke, 'Check out the release'),
    /ref: \$\{\{ needs.cloudflare.outputs.sha \}\}\n/,
  )
  const apply = step(gke, 'Apply the manifests')
  assert.match(apply, /working-directory: deploy\/production\n/)
  assert.match(apply, /SERVER: \$\{\{ needs.cloudflare.outputs.server \}\}\n/)
  assert.match(
    apply,
    /kustomize edit set image "ghcr.io\/mia-cx\/textile\/server=\$SERVER"\n\s+kubectl apply -k \.\n/,
  )
  assert.match(
    step(gke, 'Sign in to Google Cloud'),
    /workload_identity_provider: projects\/248969293116\/locations\/global\/workloadIdentityPools\/github\/providers\/textile\n\s+service_account: textile-deployer@textile-515510.iam.gserviceaccount.com\n/,
  )
  assert.match(
    step(gke, 'Wait for the rollouts'),
    /for workload in deployment\/cloudflared statefulset\/textile-bot-host; do\n\s+kubectl --namespace textile rollout status "\$workload"/,
  )
  // Google Cloud's sign-in stays out of the job that runs the checks and builds.
  assert.doesNotMatch(job(deploy, 'cloudflare'), /id-token/)

  // A called workflow gets no permission its caller doesn't grant, and fails to start without one.
  const granted = job(workflow('release'), 'deploy')
  for (const [, permission] of deploy.matchAll(/^ {6}([\w-]+: (?:read|write))$/gm))
    assert.ok(granted.includes(`\n      ${permission}\n`), permission)
})

/**
 * Evaluates a GitHub Actions expression from the subset the workflows' concurrency groups use:
 * strings, `true`/`false`/`null`, context paths, `format()`, `==`, `!=`, `&&`, `||` and
 * parentheses. `&&` and `||` return an operand, and `==` compares strings case-insensitively and
 * coerces anything else to a number, as Actions does. A missing context property is `null`.
 */
const evaluate = (expression, context) => {
  const tokens = [
    ...expression.matchAll(/\s*(\(|\)|,|&&|\|\||==|!=|'(?:[^']|'')*'|[\w.-]+)/gy),
  ].map(([, token]) => token)
  assert.equal(tokens.join('').length, expression.replaceAll(/\s/g, '').length, expression)
  let position = 0
  const next = () => tokens[position++]
  const equal = (a, b) =>
    typeof a === 'string' && typeof b === 'string'
      ? a.toLowerCase() === b.toLowerCase()
      : Number(a ?? 0) === Number(b ?? 0)
  const primary = () => {
    const token = next()
    if (token === '(') {
      const value = or()
      assert.equal(next(), ')')
      return value
    }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'")
    if (['true', 'false', 'null'].includes(token)) return JSON.parse(token)
    if (token === 'format') {
      assert.equal(next(), '(')
      const [template, ...args] = [or()]
      let separator = next()
      for (; separator === ','; separator = next()) args.push(or())
      assert.equal(separator, ')')
      return template.replaceAll(/\{(\d+)\}/g, (_, index) => String(args[index] ?? ''))
    }
    return token.split('.').reduce((value, key) => value?.[key], context) ?? null
  }
  const comparison = () => {
    const left = primary()
    const operator = tokens[position]
    if (operator !== '==' && operator !== '!=') return left
    next()
    return equal(left, primary()) === (operator === '==')
  }
  const and = () => {
    let value = comparison()
    while (tokens[position] === '&&') {
      next()
      const right = comparison()
      value = value ? right : value
    }
    return value
  }
  const or = () => {
    let value = and()
    while (tokens[position] === '||') {
      next()
      const right = and()
      value = value ? value : right
    }
    return value
  }
  const value = or()
  assert.equal(position, tokens.length, expression)
  return value
}

/** A workflow's top-level concurrency group, rendered for one run's context. */
const concurrencyGroup = (source, context) =>
  source
    .match(/^concurrency:\n {2}group: (.*)$/m)[1]
    .replaceAll(/\$\{\{(.*?)\}\}/g, (_, expression) => String(evaluate(expression, context) ?? ''))

test('a version-only Release run never shares a group with one that can deploy', () => {
  const release = workflow('release')
  const sha = 'a'.repeat(40)
  const other = 'b'.repeat(40)
  const group = (event_name, inputs, ref = 'refs/heads/main') =>
    concurrencyGroup(release, { github: { event_name, sha, ref }, inputs })

  const push = group('push', {})
  const retry = group('workflow_dispatch', { retry_release_commit: sha })
  const versionOnly = group('workflow_dispatch', { retry_release_commit: '' })
  // A push can be a release merge and a retry deploys, so both keep their commit's own group.
  assert.equal(push, `release-${sha}`)
  assert.equal(retry, `release-${sha}`)
  assert.equal(group('workflow_dispatch', { retry_release_commit: other }), `release-${other}`)
  // The stale-run hand-off for the same commit queues apart, so it can't replace either of them.
  assert.equal(versionOnly, 'release-version-refs/heads/main')
  assert.notEqual(versionOnly, push)
  assert.notEqual(versionOnly, retry)
  // A no-input dispatch on another branch, at the same commit, can't replace main's hand-off or
  // anything that deploys.
  const elsewhere = group('workflow_dispatch', { retry_release_commit: '' }, 'refs/heads/feature')
  assert.equal(elsewhere, 'release-version-refs/heads/feature')
  for (const taken of [versionOnly, push, retry]) assert.notEqual(elsewhere, taken)
  // Its release-PR update still waits its turn behind any other.
  assert.match(
    job(release, 'release-pr'),
    /concurrency:\n\s+group: release-pr\n\s+cancel-in-progress: false/,
  )
})

test('only a release merge or an explicit retry deploys, and CI proves the tree it checked', () => {
  const release = workflow('release')
  const deploy = job(release, 'deploy')
  assert.match(
    deploy,
    /if: needs.plan.outputs.release == 'true' \|\| inputs.retry_release_commit != ''/,
  )
  assert.match(deploy, /release_sha: \$\{\{ needs.plan.outputs.release_sha \}\}/)
  assert.match(deploy, /checks_validated: \$\{\{ needs.plan.outputs.validated == 'true' \}\}/)
  assert.match(job(release, 'tag'), /needs.deploy.result == 'success'/)
  // A retry must name a release that bumped one of the apps the tag job tags.
  assert.ok(
    step(job(release, 'plan'), 'Resolve release commit').includes(
      `for app in ${releasedApps.join(' ')}; do`,
    ),
  )
  assert.match(job(release, 'release-pr'), /if: inputs.retry_release_commit == ''/)
  const ci = job(workflow('ci'), 'check')
  for (const name of ['Record the tested release tree', 'Upload the tested release tree'])
    assert.match(
      step(ci, name),
      /if: github.event_name == 'pull_request' && github.head_ref == 'changeset-release\/main' && steps.scope.outputs.everything == 'true'\n/,
    )
  assert.match(step(ci, 'Record the tested release tree'), /git rev-parse 'HEAD\^\{tree\}'/)
  assert.match(step(ci, 'Upload the tested release tree'), /name: release-check-tree/)
})

const script = fileURLToPath(new URL('./release-merge.mjs', import.meta.url))
const releasePr = (sha, merged_at, repository = 'mia-cx/textile') => ({
  merged_at,
  merge_commit_sha: sha,
  base: { ref: 'main', repo: { full_name: repository } },
  head: { ref: 'changeset-release/main', repo: { full_name: repository } },
})

/**
 * Runs a workflow step's `run: |` script the way Actions does (`bash -e`), from `directory`, with
 * the stand-in commands written there first on PATH. Returns its exit status and stdout, and what
 * it wrote to $GITHUB_OUTPUT and $GITHUB_ENV.
 */
const runStep = (stepText, directory, env) => {
  const [, body] = stepText.match(/run: \|\n([\s\S]*)$/)
  const output = join(directory, 'output')
  const environment = join(directory, 'environment')
  writeFileSync(output, '')
  writeFileSync(environment, '')
  // No rc files: bash reads ~/.bashrc when stdin is a socket, as Node's pipes are.
  const shell = body.replaceAll(/^ {10}/gm, '')
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', shell], {
    cwd: directory,
    encoding: 'utf8',
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      GITHUB_ENV: environment,
      GITHUB_REPOSITORY: 'mia-cx/textile',
      GITHUB_REPOSITORY_OWNER: 'mia-cx',
      REGISTRY: 'ghcr.io',
      ...env,
    },
  })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: readFileSync(output, 'utf8'),
    environment: readFileSync(environment, 'utf8'),
  }
}

/**
 * A stand-in `gh` that logs its arguments. `gh api` answers the release branch's parent with
 * $RELEASE_BASE, failing like a 404 when it is unset, and anything else with $MAIN_HEAD.
 * `gh pr list` answers whether the release PR is open with $RELEASE_PR_OPEN, failing when unset.
 */
const fakeGh = (directory) =>
  writeFileSync(
    join(directory, 'gh'),
    `#!/bin/sh
echo "$*" >> "$GH_LOG"
case "$*" in
  "pr list"*) [ -n "$RELEASE_PR_OPEN" ] || exit 1; printf '%s\\n' "$RELEASE_PR_OPEN" ;;
  api*changeset-release*) [ -n "$RELEASE_BASE" ] || exit 1; printf '%s\\n' "$RELEASE_BASE" ;;
  api*check-runs*) printf '%s\\n' "$HEAD_CHECKED" ;;
  api*) printf '%s\\n' "$MAIN_HEAD" ;;
esac
`,
    { mode: 0o755 },
  )

test('one lock covers the whole deploy, which ships the newest release unless a retry names one', () => {
  const deployCall = job(workflow('release'), 'deploy')
  assert.match(
    deployCall,
    /concurrency:\n\s+group: production-deploy\n\s+cancel-in-progress: false/,
  )
  assert.match(deployCall, /retry: \$\{\{ inputs.retry_release_commit != '' \}\}/)
  assert.match(deployCall, /pull-requests: read/)
  const deploy = workflow('deploy')
  assert.doesNotMatch(
    deploy,
    /concurrency:/,
    'a lock inside deploy.yml would leave the checks outside it',
  )
  assert.match(deploy, /deployed_sha:\n[^\n]*\n\s+value: \$\{\{ jobs.cloudflare.outputs.sha \}\}/)
  // The checks, the migrations, and every Worker all use the resolved release.
  const cloudflare = job(deploy, 'cloudflare')
  assert.match(
    step(cloudflare, 'Check out the release'),
    /ref: \$\{\{ steps.target.outputs.sha \}\}/,
  )
  assert.match(
    step(cloudflare, 'Resolve the release to deploy'),
    /echo "RELEASE_SHA=\$sha" >> "\$GITHUB_ENV"/,
  )
  // The requested SHA only feeds the resolver and the summary, never what deploys.
  const requested = [...cloudflare.matchAll(/^.*inputs\.release_sha.*$/gm)].map(([line]) => line)
  assert.equal(requested.length, 2, requested.join('\n'))
  for (const line of requested) assert.match(line, /^\s+REQUESTED_SHA: /)
  assert.match(
    step(cloudflare, 'Report what was deployed'),
    /Production's Workers run \\`\$RELEASE_SHA\\`\.[\s\S]*GITHUB_STEP_SUMMARY/,
  )
})

test('every attempt resolves the newest release and reuses checks only for the tree they passed', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'textile-release-resolve-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  // The step runs from the workspace, with the release tooling checked out beside the release.
  const tooling = join(directory, 'release-tooling', '.github', 'scripts')
  mkdirSync(tooling, { recursive: true })
  copyFileSync(script, join(tooling, 'release-merge.mjs'))
  const requested = 'a'.repeat(40)
  const newer = 'b'.repeat(40)
  writeFileSync(
    join(directory, 'gh'),
    `#!/bin/sh\n[ -n "$NEWEST_PAGES" ] || exit 1\nprintf '%s' "$NEWEST_PAGES"\n`,
    { mode: 0o755 },
  )
  const resolveStep = step(job(workflow('deploy'), 'cloudflare'), 'Resolve the release to deploy')
  const resolve = (env, newest) => {
    const { status, output, environment } = runStep(resolveStep, directory, {
      REQUESTED_SHA: requested,
      RETRY: 'false',
      CHECKS_VALIDATED: 'true',
      NEWEST_PAGES: newest ? JSON.stringify([[releasePr(newest, '2026-02-01T00:00:00Z')]]) : '',
      ...env,
    })
    return { status, output, environment }
  }

  // Still the newest: the release PR's checks stand.
  assert.deepEqual(resolve({}, requested), {
    status: 0,
    output: `sha=${requested}\nchecked=true\n`,
    environment: `RELEASE_SHA=${requested}\n`,
  })
  // A re-run after a newer release merged deploys that release, and checks it first.
  assert.deepEqual(resolve({}, newer), {
    status: 0,
    output: `sha=${newer}\n`,
    environment: `RELEASE_SHA=${newer}\n`,
  })
  // A retry pins its commit without asking GitHub, and is checked unless its PR passed.
  assert.deepEqual(resolve({ RETRY: 'true', CHECKS_VALIDATED: 'false' }), {
    status: 0,
    output: `sha=${requested}\n`,
    environment: `RELEASE_SHA=${requested}\n`,
  })
  // No release found, or nothing resolved: the job stops before checking anything out.
  for (const [env, newest] of [[{}, undefined], [{ RETRY: 'true', REQUESTED_SHA: '' }]]) {
    const failed = resolve(env, newest)
    assert.notEqual(failed.status, 0, JSON.stringify(env))
    assert.equal(failed.output, '')
    assert.equal(failed.environment, '')
  }
})

test('the newest release merge is what production deploys, whichever run asks', () => {
  const repository = 'mia-cx/textile'
  const older = releasePr('a'.repeat(40), '2026-01-01T00:00:00Z')
  const newer = releasePr('b'.repeat(40), '2026-02-01T00:00:00Z')
  const fork = {
    ...releasePr('c'.repeat(40), '2026-03-01T00:00:00Z'),
    head: { ...newer.head, repo: { full_name: 'fork/textile' } },
  }
  const closed = { ...releasePr('d'.repeat(40), '2026-03-01T00:00:00Z'), merged_at: null }
  assert.equal(newestReleaseMerge([newer, older, fork, closed], repository), newer.merge_commit_sha)
  assert.equal(newestReleaseMerge([], repository), undefined)

  const newest = (sha, pages) =>
    spawnSync(process.execPath, [script, sha, repository, 'newest'], {
      input: JSON.stringify(pages),
      encoding: 'utf8',
    })
  // Pages as `gh api --paginate --slurp` returns them, newest release on the second page.
  const pages = [[older], [newer, fork, closed]]
  const current = newest(newer.merge_commit_sha, pages)
  assert.equal(current.status, 0, current.stderr)
  assert.equal(current.stdout, `${newer.merge_commit_sha}\n`)
  assert.equal(current.stderr, '')
  // An older run that survived the queue deploys the newer release instead of failing.
  const stale = newest(older.merge_commit_sha, pages)
  assert.equal(stale.status, 0, stale.stderr)
  assert.equal(stale.stdout, `${newer.merge_commit_sha}\n`)
  assert.match(stale.stderr, /::notice::b{40} merged after a{40}/)
  const none = newest(older.merge_commit_sha, [])
  assert.equal(none.status, 1)
  assert.equal(none.stdout, '')
})

test('every app version up to the deployed release gets a tag on the release that bumped it', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'textile-release-tags-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Release test')
  git('config', 'user.email', 'release@example.test')
  git('config', 'commit.gpgsign', 'false')
  const commit = (message, versions = {}) => {
    for (const [app, version] of Object.entries(versions)) {
      mkdirSync(join(directory, 'apps', app), { recursive: true })
      writeFileSync(join(directory, 'apps', app, 'package.json'), JSON.stringify({ version }))
    }
    writeFileSync(join(directory, 'log'), message)
    git('add', '.')
    git('commit', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  commit('base', { auth: '0.1.0', web: '0.1.0', server: '0.1.0' })
  const a = commit('release A', { auth: '0.2.0' })
  commit('ordinary push')
  const b = commit('release B', { web: '0.2.0', server: '0.2.0' })
  const c = commit('release C', { auth: '0.3.0' })
  // D merged after the tag job's checkout, so the API lists it but the local clone never saw it.
  const unseen = 'f'.repeat(40)
  assert.throws(() => git('cat-file', '-e', unseen))
  const pages = [
    [releasePr(c, '2026-03-01T00:00:00Z'), releasePr(a, '2026-01-01T00:00:00Z')],
    [releasePr(b, '2026-02-01T00:00:00Z'), releasePr(unseen, '2026-04-01T00:00:00Z')],
  ]
  const tags = (deployed) =>
    spawnSync(process.execPath, [script, deployed, 'mia-cx/textile', 'tags'], {
      cwd: directory,
      input: JSON.stringify(pages),
      encoding: 'utf8',
    })

  // B deployed for A as well, so A's auth version is tagged on A, and C and D aren't live yet.
  const deployedB = tags(b)
  assert.equal(deployedB.status, 0, deployedB.stderr)
  assert.equal(deployedB.stdout, `auth-v0.2.0 ${a}\nweb-v0.2.0 ${b}\nserver-v0.2.0 ${b}\n`)
  // A deployed commit the clone lacks is an error, not an empty list.
  const missingDeployed = tags(unseen)
  assert.equal(missingDeployed.status, 1)
  assert.match(missingDeployed.stderr, new RegExp(`::error::Cannot read the history of ${unseen}`))
  // A re-run lists only what is still untagged.
  git('tag', 'auth-v0.2.0', a)
  git('tag', 'web-v0.2.0', b)
  assert.equal(tags(b).stdout, `server-v0.2.0 ${b}\n`)
  // A rollback to A tags nothing newer than A.
  assert.equal(tags(a).stdout, '')
  // A tag on another commit fails before anything is tagged.
  git('tag', 'server-v0.2.0', a)
  const conflict = tags(b)
  assert.equal(conflict.status, 1)
  assert.equal(conflict.stdout, '')
  assert.match(
    conflict.stderr,
    new RegExp(`::error::server-v0.2.0 already tags ${a}, not the release ${b}`),
  )
})

test('Worker tags follow their deploy, and only server tags wait for an image', () => {
  const tag = job(workflow('release'), 'tag')
  assert.match(tag, /needs: deploy\n/)
  assert.match(tag, /DEPLOYED_SHA: \$\{\{ needs.deploy.outputs.deployed_sha \}\}/)
  assert.match(
    step(tag, 'List untagged releases'),
    /release-merge.mjs "\$DEPLOYED_SHA" "\$GITHUB_REPOSITORY" tags > "\$RUNNER_TEMP\/release-tags"/,
  )
  const workers = step(tag, "Tag the Workers' releases")
  const server = step(tag, "Tag the server's releases")
  assert.ok(
    tag.indexOf("- name: Tag the Workers' releases\n") <
      tag.indexOf("- name: Tag the server's releases\n"),
  )
  assert.match(workers, /case "\$tag" in server-\*\) continue ;; esac/)
  assert.doesNotMatch(workers, /docker|gh run/)
  assert.match(server, /if: steps.tags.outputs.server == 'true'/)
  assert.match(server, /case "\$tag" in server-\*\) ;; \*\) continue ;; esac/)
  assert.match(server, /gh run list --workflow ci.yml --commit "\$sha" --event push/)
  assert.match(server, /image="ghcr.io\/\$GITHUB_REPOSITORY\/server:sha-\$sha"/)
  // A missing image fails the step, after every other server tag has had its turn.
  assert.match(
    server,
    /if ! docker buildx imagetools inspect "\$image"[^\n]*\n[^\n]*::error::[^\n]*\n\s+failed=1\n\s+continue/,
  )
  assert.match(server, /exit "\$failed"\s*$/)
  assert.match(tag, /packages: read/)
})

test("only a run on main's head versions the release PR, and a stale one hands off to main", (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'textile-release-pr-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  fakeGh(directory)
  const releasePrJob = job(workflow('release'), 'release-pr')
  const fresh = step(releasePrJob, "Check this run is main's head")
  const head = 'b'.repeat(40)
  const old = 'a'.repeat(40)
  const run = (sha, releaseBase, prOpen = 'true') => {
    const log = join(directory, 'gh-log')
    writeFileSync(log, '')
    const result = runStep(fresh, directory, {
      GH_LOG: log,
      MAIN_HEAD: head,
      GITHUB_SHA: sha,
      RELEASE_BASE: releaseBase ?? '',
      RELEASE_PR_OPEN: prOpen ?? '',
    })
    return { ...result, dispatched: /^workflow run /m.test(readFileSync(log, 'utf8')) }
  }

  // The head versions a release PR still based on an older main, or the first one.
  for (const base of [old, undefined]) {
    const current = run(head, base)
    assert.equal(current.status, 0)
    assert.equal(current.output, 'current=true\n')
    assert.equal(current.dispatched, false)
  }
  // A re-run of an older push leaves the PR alone and starts a fresh run on main, which also
  // covers a head run this one displaced from the `release-pr` queue.
  for (const base of [old, undefined]) {
    const stale = run(old, base)
    assert.equal(stale.status, 0)
    assert.equal(stale.output, '')
    assert.match(stale.stdout, new RegExp(`::notice::main is now at ${head}`))
    assert.equal(stale.dispatched, true)
  }
  assert.match(fresh, /gh workflow run release.yml --repo "\$GITHUB_REPOSITORY" --ref main/)
  // A PR that already versions main's head stays as it is, so its checks stand.
  for (const sha of [head, old]) {
    const settled = run(sha, head)
    assert.equal(settled.status, 0)
    assert.equal(settled.output, '')
    assert.equal(settled.dispatched, false)
    assert.match(settled.stdout, /::notice::The release pull request already versions main's head/)
  }
  assert.match(
    fresh,
    /gh pr list --repo "\$GITHUB_REPOSITORY" --head changeset-release\/main --base main --state open/,
  )
  // A current branch with no open PR, as when the action pushed it but failed to open the PR, or a
  // lookup that fails (null): version as usual so the action opens the PR, and a stale run hands
  // off.
  for (const prOpen of ['false', null]) {
    const opens = run(head, head, prOpen)
    assert.equal(opens.status, 0)
    assert.equal(opens.output, 'current=true\n', String(prOpen))
    assert.equal(opens.dispatched, false)
    const handsOff = run(old, head, prOpen)
    assert.equal(handsOff.status, 0)
    assert.equal(handsOff.output, '')
    assert.equal(handsOff.dispatched, true, String(prOpen))
  }
  assert.match(releasePrJob, /actions: write/)
  // Every step after the check, the changesets action above all, needs a current run.
  const later = releasePrJob.slice(releasePrJob.indexOf("- name: Check this run is main's head\n"))
  const steps = later.split('\n      - name: ').slice(1)
  assert.ok(steps.some((body) => body.startsWith('Open or update the release pull request\n')))
  for (const body of steps)
    assert.match(body, /\n {8}if: steps.fresh.outputs.current == 'true'\n/, body.split('\n')[0])
})

test("each main commit builds on its own, and GKE staging always moves to main's head", (t) => {
  const ci = workflow('ci')
  // A re-run of an old push gets its own group, so it never displaces the head's queued build.
  assert.match(
    ci,
    /concurrency:\n {2}group: ci-\$\{\{ github.ref == 'refs\/heads\/main' && github.sha \|\| github.ref \}\}\n/,
  )
  // Parallel builds would race to move a branch tag, so images get only fixed tags.
  const tags = step(job(ci, 'manifest'), 'Compute tags')
  assert.match(tags, /type=sha,format=long/)
  assert.doesNotMatch(tags, /type=ref|type=raw|type=edge/)
  const staging = job(ci, 'staging-gke')
  // Bot hosts roll out only after their commit's storage Worker deployed.
  assert.match(staging, /\n {4}needs: \[manifest, staging-storage\]\n/)
  assert.match(
    staging,
    /\n {4}if: github.event_name == 'push' && github.ref == 'refs\/heads\/main'\n/,
  )
  assert.match(staging, /concurrency:\n\s+group: staging-gke\n\s+cancel-in-progress: false/)
  assert.match(
    staging,
    /permissions:\n\s+contents: read\n\s+packages: read\n\s+checks: read\n\s+deployments: write\n(\s+#.*\n)?\s+id-token: write\n/,
  )
  // Staging no longer pins images in mia-cx/yggdrasil-spec.
  assert.doesNotMatch(ci, /yggdrasil|YGG_/)

  const directory = mkdtempSync(join(tmpdir(), 'textile-staging-head-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  fakeGh(directory)
  // A stand-in registry: `docker buildx imagetools inspect <ref>` knows only $PUBLISHED refs, and
  // answers every request with buildx's 503 error while $REGISTRY_DOWN is set.
  writeFileSync(
    join(directory, 'docker'),
    `#!/bin/sh
if [ -n "$REGISTRY_DOWN" ]; then
  echo "ERROR: unexpected status from HEAD request to https://ghcr.io/v2/x/manifests/y: 503 Service Unavailable" >&2
  exit 1
fi
case " $PUBLISHED " in
  *" $4 "*) printf '{"digest":"sha256:%s"}\\n' "$(printf %s "$4" | sha256sum | cut -c1-64)" ;;
  *) echo "ERROR: $4: not found" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const image = (sha) => `ghcr.io/mia-cx/textile/server:sha-${sha}`
  const pin = (sha) =>
    `ghcr.io/mia-cx/textile/server@sha256:${createHash('sha256').update(image(sha)).digest('hex')}`
  const head = 'b'.repeat(40)
  const old = 'a'.repeat(40)
  const ghLog = join(directory, 'gh-log')
  // Every run works on main's head, whichever commit started it.
  const resolved = runStep(step(staging, "Resolve main's head"), directory, {
    GH_LOG: ghLog,
    MAIN_HEAD: head,
    GITHUB_SHA: old,
  })
  assert.equal(resolved.output, `sha=${head}\n`)
  // $HEAD_CHECKED answers whether the head's storage deploy succeeded.
  const resolve = (sha, published, env = {}) =>
    runStep(step(staging, "Resolve the head's server image"), directory, {
      GH_LOG: ghLog,
      HEAD_SHA: head,
      GITHUB_SHA: sha,
      PUBLISHED: published.join(' '),
      HEAD_CHECKED: 'true',
      ...env,
    })
  const headDeploy = `server=${pin(head)}\n`

  // The head's own run deploys it; its `needs: staging-storage` already deployed its storage.
  const current = resolve(head, [image(head)], { HEAD_CHECKED: 'false' })
  assert.equal(current.status, 0, current.stderr)
  assert.equal(current.output, headDeploy)
  // A re-run of an old push, or one that displaced the head's staging job, deploys the head.
  writeFileSync(ghLog, '')
  const stale = resolve(old, [image(head), image(old)])
  assert.equal(stale.status, 0)
  assert.equal(stale.output, headDeploy)
  assert.match(
    readFileSync(ghLog, 'utf8'),
    new RegExp(`commits/${head}/check-runs\\?check_name=Deploy%20staging%20storage`),
  )
  assert.match(job(ci, 'staging-storage'), /^ {4}name: Deploy staging storage\n/)
  // Until the head's storage Worker deploys, its own CI run deploys it.
  const unstored = resolve(old, [image(head), image(old)], { HEAD_CHECKED: 'false' })
  assert.equal(unstored.status, 0, unstored.stderr)
  assert.equal(unstored.output, '')
  assert.match(
    unstored.stdout,
    new RegExp(`::notice::main is at ${head}, whose storage Worker isn't deployed yet`),
  )
  // Until the head's image exists, its own CI run deploys it.
  const early = resolve(old, [image(old)])
  assert.equal(early.status, 0)
  assert.equal(early.output, '')
  assert.match(
    early.stdout,
    new RegExp(`::notice::main is at ${head}, whose server image isn't published yet`),
  )
  // This run's own image just published, so its absence is a failure.
  assert.notEqual(resolve(head, []).status, 0)
  // Any other registry error fails, even for an older run, so the run shows red and can be re-run.
  const down = resolve(old, [image(head)], { REGISTRY_DOWN: 'true' })
  assert.notEqual(down.status, 0)
  assert.equal(down.output, '')
  assert.doesNotMatch(down.stdout, /::notice::/)

  const order = [
    "Resolve main's head",
    'Check out repository',
    'Compare with the last deploy',
    'Log in to GHCR',
    "Resolve the head's server image",
    'Sign in to Google Cloud',
    'Set up gcloud',
    'Get cluster credentials',
    'Apply the manifests',
    'Wait for the rollouts',
    'Record the deploy',
  ]
  const positions = order.map((name) => staging.indexOf(`- name: ${name}\n`))
  assert.ok(
    positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])),
    `GKE staging steps out of order: ${positions}`,
  )
  // Nothing asks for the image unless the bot hosts changed, and nothing touches GKE, or records a
  // deploy, without that image.
  for (const [names, condition] of [
    [order.slice(3, 5), "steps.scope.outputs.deploy == 'true'"],
    [order.slice(5), "steps.image.outputs.server != ''"],
  ])
    for (const name of names) assert.ok(step(staging, name).includes(`if: ${condition}\n`), name)
  checkDeployRecord(staging)
  // The head's manifests, with the head's image.
  assert.match(step(staging, 'Check out repository'), /ref: \$\{\{ steps.head.outputs.sha \}\}\n/)
  const apply = step(staging, 'Apply the manifests')
  assert.match(apply, /working-directory: deploy\/staging\n/)
  assert.match(apply, /SERVER: \$\{\{ steps.image.outputs.server \}\}\n/)
  assert.match(
    apply,
    /kustomize edit set image "ghcr.io\/mia-cx\/textile\/server=\$SERVER"\n\s+kubectl apply -k \.\n/,
  )
  assert.match(
    step(staging, 'Sign in to Google Cloud'),
    /workload_identity_provider: projects\/248969293116\/locations\/global\/workloadIdentityPools\/github\/providers\/textile\n\s+service_account: textile-staging-deployer@textile-515510.iam.gserviceaccount.com\n/,
  )
  assert.match(step(staging, 'Set up gcloud'), /install_components: gke-gcloud-auth-plugin\n/)
  assert.match(
    step(staging, 'Get cluster credentials'),
    /gcloud container clusters get-credentials textile --project=textile-515510 --location=us-east1 --dns-endpoint/,
  )
  const rollouts = step(staging, 'Wait for the rollouts')
  for (const workload of ['deployment/cloudflared', 'statefulset/textile-bot-host'])
    assert.match(rollouts, new RegExp(`\\b${workload}\\b`))
  // Central runs on Cloudflare, so no rollout waits for it.
  assert.doesNotMatch(rollouts, /textile-central/)
  assert.match(rollouts, /kubectl --namespace textile-staging rollout status "\$workload"/)
})

/** Checks that a staging job compares its head with its own last deploy, and records its own. */
const checkDeployRecord = (deploy) => {
  for (const [name, mode] of [
    ['Compare with the last deploy', 'deploy'],
    ['Record the deploy', 'deployed'],
  ])
    assert.ok(
      step(deploy, name).includes(`run: node .github/scripts/affected.mjs ${mode} "$GITHUB_JOB"\n`),
      name,
    )
  assert.match(step(deploy, 'Compare with the last deploy'), /id: scope\n/)
  assert.match(deploy, /\n {6}deployments: write\n/)
  // The comparison needs the commits in between.
  assert.match(step(deploy, 'Check out repository'), /fetch-depth: 0\n/)
}

/**
 * Checks a staging Worker's deploy job: it runs on pushes to `main` after `check`, one at a time, and
 * deploys main's head once that head has passed its checks, if its Worker changed. `steps` are the
 * job's steps between the comparison and the record, in order, and `wrangler` the ones among them
 * that get the Cloudflare token.
 */
const checkStagingWorkerJob = (t, name, steps, wrangler, condition = '', needs = 'check') => {
  const deploy = job(workflow('ci'), name)
  assert.ok(deploy.includes(`\n    needs: ${needs}\n`), `${name} needs ${needs}`)
  assert.ok(
    deploy.includes(
      `\n    if: github.event_name == 'push' && github.ref == 'refs/heads/main'${condition}\n`,
    ),
    `${name} deploys only main`,
  )
  assert.match(
    deploy,
    new RegExp(`concurrency:\\n\\s+group: ${name}\\n\\s+cancel-in-progress: false`),
  )
  assert.match(deploy, /permissions:\n\s+contents: read\n\s+checks: read\n/)

  // A Worker binding the broker deploys the very commit the broker job deployed, never a newer
  // head, so it never runs against an older broker than its own.
  const first = needs === 'check' ? "Resolve main's checked head" : "Take the broker's commit"
  const directory = mkdtempSync(join(tmpdir(), `textile-${name}-`))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  fakeGh(directory)
  const head = 'b'.repeat(40)
  const old = 'a'.repeat(40)
  if (first === "Take the broker's commit") {
    assert.match(step(deploy, first), /SHA: \$\{\{ needs\.staging-broker\.outputs\.sha \}\}\n/)
    const take = (sha) =>
      runStep(step(deploy, first), directory, {
        GH_LOG: join(directory, 'gh-log'),
        MAIN_HEAD: head,
        SHA: sha,
      })
    // The broker's commit, while it is still main's head.
    const current = take(head)
    assert.equal(current.status, 0, current.stderr)
    assert.equal(current.output, `sha=${head}\n`)
    // A retry after main moved on deploys nothing, so staging never rolls back.
    const retried = take(old)
    assert.equal(retried.status, 0, retried.stderr)
    assert.equal(retried.output, '')
    // Nor does a run whose broker job deployed nothing.
    const empty = take('')
    assert.equal(empty.status, 0, empty.stderr)
    assert.equal(empty.output, '')
  } else {
    const resolve = (sha, headChecked) =>
      runStep(step(deploy, first), directory, {
        GH_LOG: join(directory, 'gh-log'),
        MAIN_HEAD: head,
        GITHUB_SHA: sha,
        HEAD_CHECKED: headChecked,
      })
    // The head's own run deploys it; its `needs: check` already proved it.
    const current = resolve(head, 'false')
    assert.equal(current.status, 0, current.stderr)
    assert.equal(current.output, `sha=${head}\n`)
    // A run main moved past, holding the lock, deploys the head in place of the head's own job,
    // which it may have displaced from GitHub's single pending slot.
    const stale = resolve(old, 'true')
    assert.equal(stale.status, 0, stale.stderr)
    assert.equal(stale.output, `sha=${head}\n`)
    // A head still being checked, or failed, is left to its own run.
    const unchecked = resolve(old, 'false')
    assert.equal(unchecked.status, 0, unchecked.stderr)
    assert.equal(unchecked.output, '')
  }

  const always = ['Check out repository', 'Compare with the last deploy']
  const whenChanged = [...steps, 'Record the deploy']
  const order = [first, ...always, ...whenChanged]
  const positions = order.map((step) => deploy.indexOf(`- name: ${step}\n`))
  assert.ok(
    positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])),
    `${name} steps out of order: ${positions}`,
  )
  // Every step after the resolve works on the head it resolved, or doesn't run, and only a Worker that
  // changed since its last deploy goes further.
  for (const later of always)
    assert.match(step(deploy, later), /if: steps.head.outputs.sha != ''\n/, later)
  for (const later of whenChanged)
    assert.match(step(deploy, later), /if: steps.scope.outputs.deploy == 'true'\n/, later)
  checkDeployRecord(deploy)
  assert.match(step(deploy, 'Check out repository'), /ref: \$\{\{ steps.head.outputs.sha \}\}\n/)
  assert.match(
    step(deploy, wrangler.at(-1)),
    /wrangler deploy --env staging --message "main \$HEAD_SHA"/,
  )
  // Only Wrangler sees the token.
  const tokenSteps = deploy
    .split('\n      - name: ')
    .slice(1)
    .filter((body) => body.includes('secrets.CLOUDFLARE_API_TOKEN'))
    .map((body) => body.slice(0, body.indexOf('\n')))
  assert.deepEqual(tokenSteps, wrangler)
  assert.equal(deploy.match(/secrets\.CLOUDFLARE_API_TOKEN/g).length, wrangler.length)
  return deploy
}

const SETUP = ['Set up pnpm', 'Set up Node.js', 'Install dependencies']

test("staging's storage Worker deploys main's head after its checks, migrations first", (t) => {
  const wrangler = ['Apply storage database migrations', 'Deploy the storage Worker']
  const storage = checkStagingWorkerJob(t, 'staging-storage', [...SETUP, ...wrangler], wrangler)
  assert.match(
    step(storage, wrangler[0]),
    /wrangler d1 migrations apply textile-storage-staging --remote --env staging/,
  )
})

test("staging's website deploys main's head after its checks, built with its docs", (t) => {
  const wrangler = ['Deploy the site']
  const web = checkStagingWorkerJob(
    t,
    'staging-web',
    [...SETUP, 'Build the site', ...wrangler],
    wrangler,
  )
  assert.match(
    step(web, 'Install dependencies'),
    /pnpm install --frozen-lockfile --filter @textile\/web --filter @textile\/docs/,
  )
  assert.match(step(web, 'Build the site'), /run: pnpm site:build\n/)
  assert.match(step(web, 'Deploy the site'), /working-directory: apps\/web\n/)
})

test("staging's broker deploys main's head after its checks, in one job, once either Worker binding it is on", (t) => {
  const wrangler = ['Deploy the broker']
  const broker = checkStagingWorkerJob(
    t,
    'staging-broker',
    [...SETUP, "Build the broker's packages", ...wrangler],
    wrangler,
    " && (vars.WORKFLOW_DISPATCH == 'on' || vars.CENTRAL_WORKER == 'on')",
  )
  assert.match(
    step(broker, 'Install dependencies'),
    /pnpm install --frozen-lockfile --filter discord-mcp --filter @textile\/broker\.\.\./,
  )
  assert.match(step(broker, 'Deploy the broker'), /working-directory: apps\/broker\n/)
  // No other job deploys it, so an older broker never lands after a newer Worker that binds it.
  const ci = workflow('ci')
  assert.equal(ci.match(/working-directory: apps\/broker\n/g)?.length, 1)
  // The commit it deployed, which the Workers binding it deploy in turn.
  assert.match(broker, /outputs:\n\s+sha: \$\{\{ steps\.head\.outputs\.sha \}\}\n/)
})

test("staging's workflow Workers deploy main's head after its checks and the broker, once switched on", (t) => {
  const wrangler = ['Deploy the dispatch Worker']
  const workflows = checkStagingWorkerJob(
    t,
    'staging-workflows',
    [...SETUP, 'Build the workspace', ...wrangler],
    wrangler,
    " && vars.WORKFLOW_DISPATCH == 'on' && needs.staging-broker.outputs.sha != ''",
    '[check, staging-broker]',
  )
  assert.match(step(workflows, 'Deploy the dispatch Worker'), /working-directory: apps\/dispatch\n/)
})

test("staging's central Worker deploys main's head after its checks, the broker, and storage, once switched on", (t) => {
  // After the broker, since central binds its Bot objects, and after storage, whose methods it calls.
  const wrangler = ['Deploy staging central']
  const central = checkStagingWorkerJob(
    t,
    'staging-central',
    [...SETUP, "Build the auth server's packages", ...wrangler],
    wrangler,
    " && vars.CENTRAL_WORKER == 'on' && needs.staging-broker.outputs.sha != ''",
    '[check, staging-broker, staging-storage]',
  )
  assert.match(
    step(central, 'Install dependencies'),
    /pnpm install --frozen-lockfile --filter discord-mcp --filter @textile\/auth-server\.\.\. --filter @textile\/broker\.\.\./,
  )
  assert.match(step(central, 'Deploy staging central'), /working-directory: apps\/auth\n/)
})

test('every job that uses the Cloudflare token takes it from an environment only `main` can use', () => {
  const users = (name) => {
    const source = workflow(name)
    return [...source.slice(source.indexOf('\njobs:\n')).matchAll(/\n {2}([\w-]+):(?=\n)/g)]
      .map(([, id]) => [id, job(source, id)])
      .filter(([, body]) => body.includes('secrets.CLOUDFLARE_API_TOKEN'))
  }
  for (const [name, environment, count] of [
    ['ci', 'staging', 6],
    ['deploy', 'production', 1],
  ]) {
    assert.equal(users(name).length, count, name)
    for (const [id, body] of users(name))
      assert.ok(
        body.includes(`\n    environment:\n      name: ${environment}\n      deployment: false\n`),
        `${name}.yml's ${id}`,
      )
  }
  // Without this, the production job's token is empty, whatever its environment holds.
  assert.deepEqual(
    users('release').map(([id]) => id),
    ['deploy'],
  )
})

test('every third-party action is pinned to a full commit SHA', () => {
  const directory = fileURLToPath(new URL('../workflows/', import.meta.url))
  for (const name of readdirSync(directory)) {
    const source = readFileSync(join(directory, name), 'utf8')
    for (const [, ref] of source.matchAll(/uses: ([^\s#]+)/g)) {
      if (ref.startsWith('./')) continue
      assert.match(ref, /@[0-9a-f]{40}$/, `${name}: ${ref}`)
    }
  }
})

test('only the exact merged release commit from this repository authorizes a deploy', () => {
  const target = { sha: 'release-sha', repository: 'owner/project' }
  const pr = {
    merged_at: '2026-01-01T00:00:00Z',
    merge_commit_sha: target.sha,
    base: { ref: 'main', repo: { full_name: target.repository } },
    head: { ref: 'changeset-release/main', repo: { full_name: target.repository } },
  }
  assert.equal(isReleaseMerge([pr], target), true)
  for (const invalid of [
    { ...pr, merged_at: null },
    { ...pr, merge_commit_sha: 'other' },
    { ...pr, base: { ref: 'textile' } },
    { ...pr, base: { ...pr.base, repo: { full_name: 'other/project' } } },
    { ...pr, head: { ...pr.head, ref: 'feature' } },
    { ...pr, head: { ...pr.head, repo: { full_name: 'fork/project' } } },
  ])
    assert.equal(isReleaseMerge([invalid], target), false, JSON.stringify(invalid))
})

test('check reuse requires a successful CI run on the exact release head', () => {
  const pr = {
    head: {
      sha: 'a'.repeat(40),
      ref: 'changeset-release/main',
      repo: { full_name: 'mia-cx/textile' },
    },
  }
  const run = {
    event: 'pull_request',
    path: '.github/workflows/ci.yml@refs/heads/main',
    head_sha: pr.head.sha,
    head_branch: pr.head.ref,
    head_repository: { full_name: pr.head.repo.full_name },
    // GitHub empties this list once the PR merges.
    pull_requests: [],
    status: 'completed',
    conclusion: 'success',
  }
  assert.equal(releaseValidated([run], pr), true)
  assert.equal(releaseValidated([], pr), false)
  for (const invalid of [
    { event: 'push' },
    { path: '.github/workflows/release.yml' },
    { head_sha: 'b'.repeat(40) },
    { head_branch: 'feature' },
    { head_repository: { full_name: 'fork/textile' } },
    { head_repository: null },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
  ]) {
    const changed = { ...run, ...invalid }
    assert.equal(releaseValidated([changed], pr), false, JSON.stringify(invalid))
    // An unrelated or failed run must not hide an earlier success.
    assert.equal(releaseValidated([changed, run], pr), true)
  }
})

test('check reuse fetches a squash-merged head and fails closed on tree, API, and ref errors', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'textile-release-validation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = join(directory, 'source')
  const checkout = join(directory, 'checkout')
  mkdirSync(source)
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(source, 'init', '-b', 'main')
  git(source, 'config', 'user.name', 'Release test')
  git(source, 'config', 'user.email', 'release@example.test')
  git(source, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(source, 'app'), 'before')
  git(source, 'add', 'app')
  git(source, 'commit', '-m', 'base')
  git(source, 'checkout', '-b', 'release-head')
  writeFileSync(join(source, 'app'), 'release')
  git(source, 'commit', '-am', 'release PR head')
  const head = git(source, 'rev-parse', 'HEAD')
  git(source, 'update-ref', 'refs/pull/123/head', head)
  git(source, 'checkout', 'main')
  writeFileSync(join(source, 'app'), 'release')
  git(source, 'commit', '-am', 'squash release')
  const sha = git(source, 'rev-parse', 'HEAD')
  const releaseTree = git(source, 'rev-parse', 'HEAD^{tree}')
  git(source, 'checkout', '-b', 'synthetic-merge')
  writeFileSync(join(source, 'capability'), 'present only in the tested synthetic merge')
  git(source, 'add', 'capability')
  git(source, 'commit', '-m', 'main-only capability in synthetic merge')
  const syntheticTree = git(source, 'rev-parse', 'HEAD^{tree}')
  git(source, 'checkout', 'main')
  git(directory, 'clone', '--no-local', '--depth=1', '--branch=main', source, checkout)
  assert.throws(() => git(checkout, 'cat-file', '-e', head))
  const repository = 'mia-cx/textile'
  const pr = {
    number: 123,
    merged_at: '2026-01-01T00:00:00Z',
    merge_commit_sha: sha,
    base: { ref: 'main', repo: { full_name: repository } },
    head: { sha: head, ref: 'changeset-release/main', repo: { full_name: repository } },
  }
  // A stand-in for `gh`: lists one successful CI run and serves its recorded tree.
  writeFileSync(
    join(directory, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.REQUEST_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'run') {
  const directory = process.argv[process.argv.indexOf('--dir') + 1];
  fs.mkdirSync(directory, { recursive: true });
  if (process.env.MISSING_EVIDENCE !== 'true')
    fs.writeFileSync(directory + '/release-check-tree.txt', process.env.TESTED_TREE + '\\n');
  process.exit(0);
}
if (process.env.API_ERROR === 'true') process.exit(1);
console.log(JSON.stringify([{ workflow_runs: [{
  id: 101, event: 'pull_request', path: '.github/workflows/ci.yml',
  head_sha: process.env.PR_HEAD, head_branch: 'changeset-release/main',
  head_repository: { full_name: 'mia-cx/textile' }, pull_requests: [],
  status: 'completed', conclusion: 'success'
}] }]));
`,
    { mode: 0o755 },
  )
  const script = fileURLToPath(new URL('./release-merge.mjs', import.meta.url))
  const run = (overrides = {}, pullRequests = [[pr]]) =>
    spawnSync(process.execPath, [script, sha, repository, 'validated'], {
      cwd: checkout,
      input: JSON.stringify(pullRequests),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(directory, 'output'),
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/main',
        REQUEST_LOG: join(directory, 'requests'),
        PR_HEAD: pullRequests[0]?.[0]?.head?.sha ?? head,
        TESTED_TREE: releaseTree,
        ...overrides,
      },
    })
  const valid = run()
  assert.equal(valid.status, 0, valid.stderr)
  assert.equal(valid.stdout, 'validated=true\n', valid.stderr)
  assert.equal(readFileSync(join(directory, 'output'), 'utf8'), 'validated=true\n')
  const [listing] = readFileSync(join(directory, 'requests'), 'utf8')
    .trim()
    .split('\n')
    .map((request) => JSON.parse(request))
  assert.deepEqual(listing, [
    'api',
    `repos/${repository}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&status=success&per_page=100`,
    '--paginate',
    '--slurp',
  ])
  // CI must have tested the release's own tree, not just matched the PR head's metadata.
  const synthetic = run({ TESTED_TREE: syntheticTree })
  assert.equal(synthetic.stdout, 'validated=false\n', synthetic.stderr)
  assert.match(synthetic.stderr, /::warning::ci.yml tested a different tree/)
  const missingEvidence = run({ MISSING_EVIDENCE: 'true' })
  assert.equal(missingEvidence.status, 0, missingEvidence.stderr)
  assert.equal(missingEvidence.stdout, 'validated=false\n')
  assert.match(missingEvidence.stderr, /::warning::Unable to reuse/)
  for (const [overrides, pulls] of [
    [{ GITHUB_EVENT_NAME: 'workflow_dispatch' }, [[pr]]],
    [{ GITHUB_REF: 'refs/heads/textile' }, [[pr]]],
    [{}, []],
    [{}, [[{ ...pr, merge_commit_sha: 'other' }]]],
    [{ API_ERROR: 'true' }, [[pr]]],
    [{}, [[{ ...pr, head: { ...pr.head, sha: 'bad' } }]]],
  ]) {
    const result = run(overrides, pulls)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'validated=false\n', JSON.stringify(overrides))
  }
  writeFileSync(join(source, 'app'), 'different merge tree')
  git(source, 'commit', '-am', 'tree mismatch')
  const different = git(source, 'rev-parse', 'HEAD')
  git(source, 'update-ref', 'refs/pull/123/head', different)
  const mismatch = run({}, [[{ ...pr, head: { ...pr.head, sha: different } }]])
  assert.equal(mismatch.stdout, 'validated=false\n', mismatch.stderr)
  assert.match(mismatch.stderr, /::warning::Release tree differs/)
  git(source, 'update-ref', '-d', 'refs/pull/123/head')
  const missing = run()
  assert.equal(missing.stdout, 'validated=false\n', missing.stderr)
  assert.match(missing.stderr, /::warning::Unable to reuse/)
})
