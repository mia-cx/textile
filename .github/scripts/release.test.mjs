import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isReleaseMerge, newestReleaseMerge, releaseValidated } from './release-merge.mjs'
import { parsePin, repinDirectory } from './staging-pins.mjs'

const workflow = (name) =>
  readFileSync(new URL(`../workflows/${name}.yml`, import.meta.url), 'utf8')
const job = (source, name) =>
  source.match(new RegExp(`\n  ${name}:\n([\\s\\S]*?)(?=\n  [\\w-]+:\n|$)`))?.[1] ?? ''
const step = (source, name) =>
  source.match(new RegExp(`- name: ${name}\n([\\s\\S]*?)(?=\n {6}(?:#|- )|$)`))?.[1] ?? ''

test('production deploys migrations, then the auth server, then the site, and only checked code', () => {
  const deploy = workflow('deploy')
  const cloudflare = job(deploy, 'cloudflare')
  const order = [
    'Check D1 access',
    'Build deployment artifacts',
    'Apply waitlist database migrations',
    'Deploy the auth server',
    'Deploy the site',
  ]
  const positions = order.map((name) => cloudflare.indexOf(`- name: ${name}\n`))
  assert.ok(
    positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])),
    `deploy steps out of order: ${positions}`,
  )
  for (const name of order) assert.doesNotMatch(step(cloudflare, name), /\bif:/, name)
  assert.match(
    step(cloudflare, 'Apply waitlist database migrations'),
    /wrangler d1 migrations apply textile-waitlist --remote --env production/,
  )
  for (const name of ['Deploy the auth server', 'Deploy the site'])
    assert.match(step(cloudflare, name), /wrangler deploy --env production/)
  assert.match(cloudflare, /CLOUDFLARE_ACCOUNT_ID: 492214885e7a580ccc1d141dfdb4dc5f/)
  // Skipped checks are only ever validated checks; a failed check never deploys.
  assert.match(job(deploy, 'check'), /if: '!inputs.checks_validated'/)
  assert.match(cloudflare, /needs: check/)
  assert.match(
    cloudflare,
    /if: \$\{\{ !cancelled\(\) && \(needs.check.result == 'success' \|\| needs.check.result == 'skipped'\) \}\}/,
  )
  assert.match(step(job(deploy, 'check'), 'Check code'), /pnpm check\n\s+pnpm spec:check/)
})

test('only a release merge or an explicit retry deploys, and CI proves the tree it checked', () => {
  const release = workflow('release')
  assert.match(release, /group: release-\$\{\{ inputs.retry_release_commit \|\| github.sha \}\}/)
  const deploy = job(release, 'deploy')
  assert.match(
    deploy,
    /if: needs.plan.outputs.release == 'true' \|\| inputs.retry_release_commit != ''/,
  )
  assert.match(deploy, /release_sha: \$\{\{ needs.plan.outputs.release_sha \}\}/)
  assert.match(deploy, /checks_validated: \$\{\{ needs.plan.outputs.validated == 'true' \}\}/)
  assert.match(job(release, 'tag'), /needs.deploy.result == 'success'/)
  assert.match(job(release, 'release-pr'), /if: inputs.retry_release_commit == ''/)
  const ci = job(workflow('ci'), 'check')
  for (const name of ['Record the tested release tree', 'Upload the tested release tree'])
    assert.match(
      step(ci, name),
      /if: github.event_name == 'pull_request' && github.head_ref == 'changeset-release\/main'/,
    )
  assert.match(step(ci, 'Record the tested release tree'), /git rev-parse 'HEAD\^\{tree\}'/)
  assert.match(step(ci, 'Upload the tested release tree'), /name: release-check-tree/)
})

test('one lock covers checks and deploy, and only a retry deploys an older release', () => {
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
  const cloudflare = job(deploy, 'cloudflare')
  const guard = "Refuse a release older than main's newest"
  const position = cloudflare.indexOf(`- name: ${guard}\n`)
  assert.ok(position >= 0, guard)
  assert.ok(position < cloudflare.indexOf('- name: Build deployment artifacts\n'))
  assert.match(step(cloudflare, guard), /if: '!inputs.retry'/)
  assert.match(
    step(cloudflare, guard),
    /release-merge.mjs "\$RELEASE_SHA" "\$GITHUB_REPOSITORY" newest/,
  )
})

test('a release that lost the race to a newer one fails instead of rolling production back', () => {
  const repository = 'mia-cx/textile'
  const release = (sha, merged_at) => ({
    merged_at,
    merge_commit_sha: sha,
    base: { ref: 'main', repo: { full_name: repository } },
    head: { ref: 'changeset-release/main', repo: { full_name: repository } },
  })
  const older = release('a'.repeat(40), '2026-01-01T00:00:00Z')
  const newer = release('b'.repeat(40), '2026-02-01T00:00:00Z')
  const fork = {
    ...release('c'.repeat(40), '2026-03-01T00:00:00Z'),
    head: { ...newer.head, repo: { full_name: 'fork/textile' } },
  }
  const closed = { ...release('d'.repeat(40), '2026-03-01T00:00:00Z'), merged_at: null }
  assert.equal(newestReleaseMerge([newer, older, fork, closed], repository), newer.merge_commit_sha)
  assert.equal(newestReleaseMerge([], repository), undefined)

  const script = fileURLToPath(new URL('./release-merge.mjs', import.meta.url))
  const check = (sha, pages) =>
    spawnSync(process.execPath, [script, sha, repository, 'newest'], {
      input: JSON.stringify(pages),
      encoding: 'utf8',
    })
  // Pages as `gh api --paginate --slurp` returns them, newest release on the second page.
  const pages = [[older], [newer, fork, closed]]
  const current = check(newer.merge_commit_sha, pages)
  assert.equal(current.status, 0, current.stderr)
  const stale = check(older.merge_commit_sha, pages)
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /::error::a{40} is not the newest release on main \(b{40} is\)/)
  assert.match(stale.stderr, /retry_release_commit=a{40}/)
  assert.equal(check(older.merge_commit_sha, []).status, 1)
})

test('the server tag waits for CI and needs its sha image to exist', () => {
  const tag = job(workflow('release'), 'tag')
  const verify = step(tag, 'Check the server image exists')
  const position = tag.indexOf('- name: Check the server image exists\n')
  assert.ok(position >= 0 && position < tag.indexOf('- name: Tag each released app\n'))
  assert.match(verify, /if: contains\(format\(' \{0\} ', env.APPS\), ' server '\)/)
  assert.match(verify, /gh run list --workflow ci.yml --commit "\$RELEASE_SHA" --event push/)
  assert.match(verify, /gh run watch "\$run"/)
  assert.match(verify, /image="ghcr.io\/\$GITHUB_REPOSITORY\/server:sha-\$RELEASE_SHA"/)
  assert.match(verify, /if ! docker buildx imagetools inspect "\$image"[\s\S]*exit 1/)
  assert.match(tag, /packages: read/)
})

test("staging only moves to a commit that is still main's head", () => {
  const staging = job(workflow('ci'), 'staging')
  const fresh = step(staging, "Check this commit is still main's head")
  assert.match(fresh, /id: fresh/)
  assert.match(fresh, /gh api "repos\/\$GITHUB_REPOSITORY\/commits\/main" --jq .sha/)
  assert.match(fresh, /if \[ "\$head" = "\$GITHUB_SHA" \]/)
  assert.match(fresh, /::notice::/)
  assert.ok(
    staging.indexOf("- name: Check this commit is still main's head\n") <
      staging.indexOf('- name: Open or update the staging pull request\n'),
  )
  assert.match(
    step(staging, 'Open or update the staging pull request'),
    /if: steps.fresh.outputs.current == 'true'/,
  )
})

test('every third-party action is pinned to a full commit SHA', () => {
  const directory = fileURLToPath(new URL('../workflows/', import.meta.url))
  // Pullfrog's installer owns its workflow file.
  for (const name of readdirSync(directory).filter((file) => file !== 'pullfrog.yml')) {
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

test('staging pins move each image to its new digest and fail when ygg no longer pins one', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'textile-staging-pins-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const old = `sha256:${'0'.repeat(64)}`
  const server = `sha256:${'1'.repeat(64)}`
  const web = `sha256:${'2'.repeat(64)}`
  const manifest = (image, digest) =>
    `spec:\n  containers:\n    - image: ghcr.io/mia-cx/textile/${image}@${digest}\n`
  writeFileSync(join(directory, 'central.yaml'), manifest('server', old))
  writeFileSync(join(directory, 'bot-host.yaml'), manifest('server', old))
  writeFileSync(join(directory, 'web.yaml'), manifest('web', web))
  writeFileSync(join(directory, 'README.md'), `ghcr.io/mia-cx/textile/server@${old}\n`)
  const pins = [
    parsePin(`ghcr.io/mia-cx/textile/server@${server}`),
    parsePin(`ghcr.io/mia-cx/textile/web@${web}`),
  ]

  assert.deepEqual(repinDirectory(directory, pins), ['bot-host.yaml', 'central.yaml'])
  const read = (name) => readFileSync(join(directory, name), 'utf8')
  assert.equal(read('central.yaml'), manifest('server', server))
  assert.equal(read('bot-host.yaml'), manifest('server', server))
  assert.equal(read('web.yaml'), manifest('web', web))
  assert.equal(read('README.md'), `ghcr.io/mia-cx/textile/server@${old}\n`)

  assert.throws(
    () => repinDirectory(directory, [parsePin(`ghcr.io/mia-cx/textile/voice@${server}`)]),
    /pins ghcr.io\/mia-cx\/textile\/voice/,
  )
  for (const ref of [
    'ghcr.io/mia-cx/textile/server:sha-abc',
    'ghcr.io/mia-cx/textile/server@sha256:short',
    `ghcr.io/mia-cx/textile/server@${server}extra`,
  ])
    assert.throws(() => parsePin(ref), /pinned by digest/, ref)
})
