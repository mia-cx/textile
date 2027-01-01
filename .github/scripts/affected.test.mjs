import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { affectedBy, deployments } from './affected.mjs'

const script = fileURLToPath(new URL('./affected.mjs', import.meta.url))
const ci = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8')
const job = (name) =>
  ci.match(new RegExp(`\n  ${name}:\n([\\s\\S]*?)(?=\n  [\\w-]+:\n|$)`))?.[1] ?? ''

/**
 * A stand-in `gh` over $STATE: the commits whose `Check` passed, and the deployments, newest first.
 * A new success makes that environment's earlier ones inactive, as GitHub does.
 */
const GH = `#!${process.execPath}
const fs = require('node:fs')
if (process.env.GITHUB_DOWN) process.exit(1)
const state = JSON.parse(fs.readFileSync(process.env.STATE, 'utf8'))
const path = process.argv[3]
const body = process.argv.includes('--input') ? JSON.parse(fs.readFileSync(0, 'utf8')) : undefined
const answer = (value) => console.log(JSON.stringify(value))
const checked = path.match(/commits\\/(\\w+)\\/check-runs/)
if (checked)
  answer({ check_runs: [{ conclusion: state.checked.includes(checked[1]) ? 'success' : 'failure' }] })
else if (path === 'graphql')
  answer({ data: { repository: { deployments: {
    nodes: state.deployments.filter((one) => one.environment === body.variables.environment),
  } } } })
else if (path.endsWith('/deployments')) {
  state.deployments.unshift({ environment: body.environment, commitOid: body.ref, state: 'PENDING' })
  answer({ id: state.deployments.length })
} else {
  const made = state.deployments.at(-path.match(/deployments\\/(\\d+)\\/statuses$/)[1])
  for (const one of state.deployments)
    if (one.environment === made.environment && one.state === 'ACTIVE') one.state = 'INACTIVE'
  made.state = { success: 'ACTIVE' }[body.state]
  answer({})
}
fs.writeFileSync(process.env.STATE, JSON.stringify(state))
`

/** A small workspace with Textile's package names, and CI's runs on it. */
const scratch = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'textile-affected-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'repository')
  const state = join(root, 'state.json')
  mkdirSync(directory)
  writeFileSync(join(root, 'gh'), GH, { mode: 0o755 })
  writeFileSync(state, JSON.stringify({ checked: [], deployments: [] }))
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Affected test')
  git('config', 'user.email', 'affected@example.test')
  git('config', 'commit.gpgsign', 'false')
  let commits = 0
  /** Commits a change to each file and returns the commit. */
  const push = (...files) => {
    commits += 1
    for (const file of files) {
      mkdirSync(dirname(join(directory, file)), { recursive: true })
      writeFileSync(join(directory, file), `${commits}`)
    }
    git('add', '.')
    git('commit', '-m', `${commits}`)
    return git('rev-parse', 'HEAD')
  }
  for (const [name, dependencies, devDependencies] of [
    ['packages/core'],
    ['packages/storage'],
    ['packages/discord-catalog'],
    ['apps/auth', ['packages/core', 'packages/storage']],
    ['apps/server', ['packages/core', 'packages/storage']],
    ['apps/broker', ['packages/core'], ['packages/storage']],
    ['packages/isolate', ['packages/core']],
    ['apps/cli', [], ['packages/isolate']],
    ['apps/web'],
    ['apps/docs'],
  ]) {
    const workspace = (names = []) => Object.fromEntries(names.map((one) => [one, 'workspace:*']))
    mkdirSync(join(directory, name), { recursive: true })
    writeFileSync(
      join(directory, name, 'package.json'),
      JSON.stringify({
        name,
        dependencies: workspace(dependencies),
        devDependencies: workspace(devDependencies),
      }),
    )
  }
  push('README.md')
  const run = (args, env = {}) => {
    const output = join(root, 'output')
    writeFileSync(output, '')
    execFileSync(process.execPath, [script, ...args], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: `${root}:${process.env.PATH}`,
        STATE: state,
        GITHUB_REPOSITORY: 'mia-cx/textile',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_OUTPUT: output,
        ...env,
      },
    })
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(/=(.*)/s).slice(0, 2)),
    )
  }
  return {
    git,
    push,
    run,
    /** Marks HEAD's `Check` as passed. */
    pass: () => {
      const now = JSON.parse(readFileSync(state, 'utf8'))
      now.checked.push(git('rev-parse', 'HEAD'))
      writeFileSync(state, JSON.stringify(now))
    },
    deploys: (environment, env) => run(['deploy', environment], env).deploy === 'true',
    deployed: (environment) => run(['deployed', environment]),
  }
}

const EVERYTHING = {
  everything: 'true',
  code: 'true',
  tests: '',
  site: 'true',
  catalog: 'true',
  cli: 'true',
  images: '["server","web","storage"]',
}

test('a pull request checks and builds what it changed and what depends on it', (t) => {
  const { git, push, run } = scratch(t)
  git('checkout', '-b', 'feature')
  /** What a pull request that touches `files` runs, from GitHub's merge of it into `main`. */
  const pullRequest = (...files) => {
    git('checkout', '-B', 'feature', 'main')
    push(...files)
    git('checkout', '--detach', 'main')
    git('merge', '--no-ff', 'feature')
    return run(['check'], {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REF: 'refs/pull/1/merge',
      // It needs nothing from GitHub.
      GITHUB_DOWN: 'true',
    })
  }
  const only = (tests, images = [], more = {}) => ({
    everything: 'false',
    code: String(tests.length > 0),
    tests: ['--passWithNoTests', ...tests].join(' '),
    site: 'false',
    catalog: 'false',
    cli: 'false',
    images: JSON.stringify(images),
    ...more,
  })
  // One app. Central's tests bundle the broker, so they run too.
  assert.deepEqual(pullRequest('apps/server/src/bin.ts'), only(['apps/server/'], ['server']))
  assert.deepEqual(pullRequest('apps/broker/src/index.ts'), only(['apps/auth/', 'apps/broker/']))
  // A package, with its dependents. The broker needs storage only to test.
  assert.deepEqual(
    pullRequest('packages/storage/src/index.ts'),
    only(
      ['apps/auth/', 'apps/broker/', 'apps/server/', 'packages/storage/'],
      ['server', 'storage'],
    ),
  )
  // The CLI's npm package has the isolate package and what that needs inside it.
  assert.deepEqual(
    pullRequest('packages/isolate/src/bundle.ts'),
    only(['apps/auth/', 'apps/cli/', 'apps/server/', 'packages/isolate/'], [], { cli: 'true' }),
  )
  // Docs are built into the site, the CLI's tests check their examples, and one page is served by the
  // server and central as well.
  assert.deepEqual(
    pullRequest('apps/docs/content/voice.md'),
    only(['apps/cli/'], ['web'], { site: 'true' }),
  )
  assert.deepEqual(
    pullRequest('apps/docs/content/building-bots.md'),
    only(['apps/auth/', 'apps/cli/', 'apps/server/'], ['server', 'web'], { site: 'true' }),
  )
  // Tests run the root's scripts, and nothing ships them.
  assert.deepEqual(pullRequest('scripts/agent.mjs'), only(['apps/auth/', 'apps/server/']))
  // Nothing runs these.
  assert.deepEqual(
    pullRequest('README.md', 'ops/production.md', '.changeset/a.md', 'apps/docs/research/a.md'),
    only([]),
  )
  // Shared files, a release, and paths nobody owns.
  for (const file of [
    'pnpm-lock.yaml',
    'tsconfig.base.json',
    '.github/workflows/ci.yml',
    'docker/server.Dockerfile',
    '.changeset/config.json',
    'apps/server/CHANGELOG.md',
    'packages/unknown/src/index.ts',
    'apps/loose.ts',
  ])
    assert.deepEqual(pullRequest(file, 'apps/server/src/bin.ts'), EVERYTHING, file)
})

test('main checks everything since the last commit that passed', (t) => {
  const { push, run, pass, deployed } = scratch(t)
  const check = (env) => run(['check'], env)
  // No commit ever passed.
  push('apps/web/src/app.html')
  assert.deepEqual(check(), EVERYTHING)
  pass()
  for (const deployment of Object.keys(deployments)) deployed(deployment)

  // A push that broke the server is not forgotten by the next, which touches only the docs.
  push('apps/server/src/bin.ts')
  assert.equal(check().tests, '--passWithNoTests apps/server/')
  push('apps/docs/content/voice.md')
  assert.deepEqual(check(), {
    everything: 'false',
    code: 'true',
    tests: '--passWithNoTests apps/cli/ apps/server/',
    site: 'true',
    catalog: 'false',
    cli: 'false',
    images: '["server","web"]',
  })
  pass()
  // Checked, but the server never reached GKE, which would find no image for this commit.
  push('README.md')
  assert.deepEqual(check(), {
    everything: 'false',
    code: 'false',
    tests: '--passWithNoTests',
    site: 'false',
    catalog: 'false',
    cli: 'false',
    images: '["server","web"]',
  })
  deployed('staging-gke')
  deployed('staging-web')
  push('README.md')
  assert.equal(check().images, '[]')
  pass()

  // GitHub not answering, a version tag, and a run by hand all check everything.
  assert.deepEqual(check({ GITHUB_DOWN: 'true' }), EVERYTHING)
  assert.deepEqual(check({ GITHUB_REF: 'refs/tags/v1.0.0' }), EVERYTHING)
  assert.deepEqual(check({ GITHUB_EVENT_NAME: 'workflow_dispatch' }), EVERYTHING)

  // A release gets every check and image, and still does when its CI is run again after a deploy.
  push('apps/web/CHANGELOG.md', 'apps/web/package.json.note')
  assert.deepEqual(check(), EVERYTHING)
  pass()
  for (const deployment of Object.keys(deployments)) deployed(deployment)
  assert.deepEqual(check(), EVERYTHING)
})

test('staging deploys an app on the first push that can, and not again until it changes', (t) => {
  const { git, push, deploys, deployed } = scratch(t)
  // Never recorded.
  assert.equal(deploys('staging-storage'), true)
  deployed('staging-storage')
  assert.equal(deploys('staging-storage'), false)
  // Each app has its own record.
  assert.equal(deploys('staging-central'), true)
  deployed('staging-central')

  // The deploy of this push failed or was displaced, so nothing recorded it.
  push('packages/storage/src/index.ts')
  assert.equal(deploys('staging-storage'), true)
  push('apps/docs/content/voice.md')
  assert.equal(deploys('staging-storage'), true)
  assert.equal(deploys('staging-central'), true, 'central bundles storage')
  deployed('staging-storage')
  assert.equal(deploys('staging-storage'), false)
  assert.equal(deploys('staging-central'), true)
  deployed('staging-central')

  // A change taken back may have been deployed in between.
  const before = git('rev-parse', 'HEAD')
  push('packages/storage/src/index.ts')
  git('checkout', before, '--', 'packages/storage')
  git('commit', '-m', 'back')
  assert.equal(git('diff', before, 'HEAD'), '')
  assert.equal(deploys('staging-storage'), true)
  deployed('staging-storage')

  assert.equal(deploys('staging-storage'), false)
  assert.equal(deploys('staging-storage', { GITHUB_DOWN: 'true' }), true)
  // The recorded commit isn't in this history.
  git('checkout', '--orphan', 'rewritten')
  push('README.md')
  assert.equal(deploys('staging-storage'), true)
})

/**
 * What these files read from outside their package through a path put together at run time, which the
 * scan below can't follow.
 */
const builtPaths = {
  'apps/auth/test/bindings.test.ts': [
    'apps/bundler/wrangler.jsonc',
    'apps/dispatch/wrangler.jsonc',
    'apps/web/wrangler.jsonc',
    'packages/storage/wrangler.jsonc',
    'deploy/production/bot-host.yaml',
    'deploy/staging/bot-host.yaml',
  ],
  'apps/auth/test/dev-vars.test.ts': ['apps/web/wrangler.jsonc', 'apps/web/.dev.vars.example'],
  'apps/auth/test/workerd.ts': ['apps/broker/src/index.ts'],
  'apps/dispatch/test/dispatch.test.ts': ['apps/broker/src/index.ts'],
  'packages/discord-catalog/scripts/check-catalog.ts': ['vendor/discord/openapi.json'],
  'packages/discord-catalog/scripts/generate-catalog.ts': ['vendor/discord/openapi.json'],
}

/** Scripts someone runs by hand, whose output is committed. */
const byHand = ['apps/web/scripts/logo.ts']

const packageOf = (file) => file.split('/').slice(0, 2).join('/')

/** The files outside its package that a file names by relative path. A directory stands in as a file in it. */
const readsByPath = (file, source) =>
  [...source.matchAll(/(?:\.\.\/)+(?:\$\{[^}]*\}|[^\s'"`),;])*/g)].flatMap(([path]) => {
    const target = join(dirname(file), path)
    if (`${target}/`.startsWith(`${packageOf(file)}/`)) return []
    // The lockfile decides what is installed.
    if (target.startsWith('node_modules/')) return []
    if (path.includes('${') || /^\.\/?$/.test(target)) {
      assert.ok(Object.hasOwn(builtPaths, file), `list what ${file} reads at ${path} in builtPaths`)
      return []
    }
    return [/\.\w+$/.test(target) ? target : join(target, 'any')]
  })

/** The root's scripts that a file names, as a test does to run one from the root. */
const rootScripts = (source) =>
  [...source.matchAll(/['"](scripts\/[\w.-]+)['"]/g)].map(([, name]) => name).filter(existsSync)

/** A file in each other workspace package that a file names, as an import does. */
const readsByName = (file, source, directories) =>
  file.endsWith('/package.json')
    ? []
    : [...source.matchAll(/['"](@[\w-]+\/[\w-]+)(?:\/[^'"]*)?['"]/g)]
        .map(([, name]) => directories.get(name))
        .filter((directory) => directory !== undefined && directory !== packageOf(file))
        .map((directory) => `${directory}/any`)

test('a change to anything a package reads outside itself affects that package', () => {
  const tracked = execFileSync('git', ['ls-files', 'apps', 'packages'], { encoding: 'utf8' })
    .trim()
    .split('\n')
  const directories = new Map(
    tracked
      .filter((file) => /^[^/]+\/[^/]+\/package\.json$/.test(file))
      .map((file) => [JSON.parse(readFileSync(file, 'utf8')).name, dirname(file)]),
  )
  const answers = new Map()
  const affected = (file) => {
    if (!answers.has(file)) answers.set(file, affectedBy([file]))
    return answers.get(file)
  }
  /** The deployments a file ends up in. */
  const deploymentsOf = (file) =>
    Object.keys(deployments).filter((name) => affected(file).deploys(deployments[name]))

  const missing = []
  const files = tracked.filter(
    (file) =>
      /\.([cm]?[jt]s|svelte|jsonc?|css)$/.test(file) &&
      !file.includes('/generated/') &&
      !byHand.includes(file),
  )
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    const reads = new Set([
      ...(builtPaths[file] ?? []),
      ...readsByPath(file, source),
      ...rootScripts(source),
      ...readsByName(file, source, directories),
    ])
    const ships = /\/tests?\//.test(file) || reads.size === 0 ? [] : deploymentsOf(file)
    for (const read of reads) {
      if (!affected(read).checks.includes(packageOf(file)))
        missing.push(`the checks of ${packageOf(file)} miss ${read}, which ${file} reads`)
      for (const name of ships)
        if (!deploymentsOf(read).includes(name))
          missing.push(`${name} misses ${read}, which ${file} reads`)
    }
  }
  assert.deepEqual(missing, [], 'declare it in package.json, or in `undeclared` in affected.mjs')
})

test('`Check` always runs, and covers every part of `pnpm check`', () => {
  const check = job('check')
  // A skipped or pending required check would let a merge through or block it for good.
  assert.doesNotMatch(check, /^ {4}(needs|if):/m)
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
  for (const part of scripts.check.split(' && ')) {
    const command = part.startsWith('pnpm ') ? part : `pnpm ${part}`
    assert.match(check, new RegExp(`run: ${command.replaceAll('.', '\\.')}( \\$TESTS)?\n`), command)
  }
})

test('CI deploys each staging app from the package its changes are judged by', () => {
  const jobs = [...ci.matchAll(/\n {2}(staging-[\w-]+):\n/g)].map(([, name]) => name)
  assert.deepEqual(jobs.sort(), Object.keys(deployments).sort())
  for (const [name, directory] of Object.entries(deployments))
    if (name !== 'staging-gke')
      assert.ok(job(name).includes(`\n        working-directory: ${directory}\n`), name)
  // An empty matrix fails a run, so a run without images skips the job that builds them.
  assert.match(job('images'), /\n {4}if: needs\.check\.outputs\.images != '\[\]'\n/)
})
