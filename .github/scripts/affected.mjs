// Works out what a change affects, so CI checks, builds and deploys only that. Run at the root of a
// checkout with its full history; each mode writes its answer to $GITHUB_OUTPUT.
//
//   node affected.mjs check
//     what this run has to check and build, against the base of the pull request or, on `main`, the
//     newest earlier commit whose `Check` passed:
//       everything=true|false
//       code=true|false     whether anything outside the site and its docs is affected
//       tests=<arguments>   for `pnpm test`; none means every test
//       site=true|false     whether `pnpm site:check` has anything to check
//       catalog=true|false  whether the published catalog package is affected
//       cli=true|false      whether the npm package of the CLI is affected
//       images=<JSON>       the images to build
//   node affected.mjs deploy <deployment>
//     deploy=true|false: whether HEAD changes that staging deployment since its last success.
//   node affected.mjs deployed <deployment>
//     records HEAD as that deployment's last success, as a GitHub deployment.
//
// Any doubt counts as everything: a path nobody owns, a missing base, or an API that doesn't answer.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The package each staging job in ci.yml deploys. */
export const deployments = {
  'staging-storage': 'packages/storage',
  'staging-bundler': 'apps/bundler',
  'staging-web': 'apps/web',
  'staging-broker': 'apps/broker',
  'staging-workflows': 'apps/dispatch',
  'staging-central': 'apps/auth',
  'staging-gke': 'apps/server',
}

/** The images ci.yml builds, each with the staging deployment that runs the same package. */
const images = { server: 'staging-gke', web: 'staging-web', storage: 'staging-storage' }

/** Checked by `pnpm site:check`, not by the root's TypeScript build and tests. */
const site = ['apps/web', 'apps/docs']

/** Read by people only. */
const inert = [
  /^[^/]+\.md$/,
  /^\.changeset\/[^/]+\.md$/,
  /^ops\/.+\.md$/,
  /^apps\/docs\/research\//,
]

/** A release: Changesets writes one for every version it bumps. Its commit gets every check and image. */
const changelog = /^(apps|packages)\/[^/]+\/CHANGELOG\.md$/

/**
 * What a package takes from outside its own directory that its package.json doesn't say: files, or a
 * whole package. `ships` ends up in what it deploys, `tests` only in its tests. affected.test.mjs
 * fails on a relative path to another package that is missing here.
 */
const undeclared = {
  'apps/web': { ships: ['apps/docs'] },
  'apps/server': {
    ships: [/^apps\/docs\/content\/building-bots\.md$/, /^deploy\//],
    // The scripts load the CLI's sign-in and relay client.
    tests: ['apps/cli', /^scripts\//],
  },
  'apps/auth': {
    ships: [/^apps\/docs\/content\/building-bots\.md$/],
    tests: [
      'apps/broker',
      'apps/cli',
      'apps/dispatch',
      /^scripts\//,
      /^deploy\//,
      /^(apps|packages)\/[^/]+\/(wrangler\.jsonc|\.dev\.vars\.example)$/,
    ],
  },
  'apps/cli': {
    // Bundled into its npm package, whose manifest can name only what npm has.
    ships: ['packages/isolate'],
    tests: [/^apps\/docs\/content\//, /^packages\/isolate\/(runtime|src)\//],
  },
  'apps/dispatch': { tests: ['apps/broker', /^apps\/auth\/test\/workerd\.ts$/] },
}

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()

/** Every workspace package's directory, with the directories its package.json depends on. */
const workspace = () => {
  const manifests = git('ls-files', 'apps', 'packages')
    .split('\n')
    .filter((file) => /^[^/]+\/[^/]+\/package\.json$/.test(file))
    .map((file) => [file.slice(0, -'/package.json'.length), JSON.parse(readFileSync(file, 'utf8'))])
  const directories = new Map(manifests.map(([directory, { name }]) => [name, directory]))
  const local = (dependencies = {}) =>
    Object.keys(dependencies).flatMap((name) => directories.get(name) ?? [])
  return new Map(
    manifests.map(([directory, { dependencies, devDependencies }]) => [
      directory,
      { ships: local(dependencies), tests: local(devDependencies) },
    ]),
  )
}

/** What changed files affect. `files` is undefined when nobody knows what changed. */
export const affectedBy = (files) => {
  const packages = workspace()
  const sources = (directory, kind) => [
    ...(packages.get(directory)?.[kind] ?? []),
    ...(undeclared[directory]?.[kind] ?? []),
  ]
  /** The packages and files that end up in what these packages ship. */
  const shipped = (from) => {
    const found = new Set(from)
    // A Set iterates over what is added on the way, so this follows dependencies to the end.
    for (const source of found)
      if (typeof source === 'string') for (const next of sources(source, 'ships')) found.add(next)
    return [...found]
  }
  const holds = (source, file) =>
    typeof source === 'string' ? file.startsWith(`${source}/`) : source.test(file)

  const changed = files?.filter((file) => !inert.some((pattern) => pattern.test(file)))
  const known = shipped([
    ...packages.keys(),
    ...[...packages.keys()].flatMap((directory) => sources(directory, 'tests')),
  ])
  const everything =
    changed === undefined
      ? 'what changed is unknown'
      : changed.find((file) => changelog.test(file) || !known.some((source) => holds(source, file)))
  const touches = (from) =>
    everything !== undefined ||
    shipped(from).some((source) => changed.some((file) => holds(source, file)))
  return {
    /** Why everything is affected, or undefined. */
    everything,
    /** Whether what the package deploys may differ. */
    deploys: (directory) => !packages.has(directory) || touches([directory]),
    /** The packages whose checks may answer differently. */
    checks: [...packages.keys()].filter((directory) =>
      touches([directory, ...sources(directory, 'tests')]),
    ),
  }
}

/**
 * Every file a commit after `base` touched, up to HEAD, even one that a later commit changed back.
 * A deployment that lands while this runs can then never leave a change out. Undefined when `base`
 * is unknown or not behind HEAD.
 */
const touchedSince = (base) => {
  if (base === undefined) return undefined
  try {
    git('merge-base', '--is-ancestor', base, 'HEAD')
  } catch {
    return undefined
  }
  const log = ['log', '--first-parent', '-m', '--name-only', '--no-renames', '--format=', '-z']
  return git(...log, `${base}..HEAD`)
    .split('\0')
    .filter(Boolean)
}

const api = (args, body) =>
  JSON.parse(
    execFileSync('gh', ['api', ...args], {
      encoding: 'utf8',
      input: body && JSON.stringify(body),
      stdio: ['pipe', 'pipe', 'inherit'],
    }),
  )

const repository = process.env.GITHUB_REPOSITORY

/** An answer from GitHub, or undefined with a warning when it doesn't give one. */
const ask = (question) => {
  try {
    return question()
  } catch (cause) {
    process.stdout.write(
      `::warning::GitHub didn't answer, so everything counts. ${cause.message}\n`,
    )
    return undefined
  }
}

/** How many commits back to look for a checked one before checking everything. */
const CHECKED_WITHIN = 20

/** The newest commit on `main` before HEAD whose `Check` passed: all of its code is checked. */
const lastChecked = () =>
  git('rev-list', '--first-parent', `--max-count=${CHECKED_WITHIN}`, 'HEAD^1')
    .split('\n')
    .find((sha) =>
      api([`repos/${repository}/commits/${sha}/check-runs?check_name=Check`]).check_runs.some(
        (run) => run.conclusion === 'success',
      ),
    )

/** The commit a deployment last succeeded with. GitHub keeps only the newest success active. */
const lastDeployed = (environment) => {
  const [owner, name] = repository.split('/')
  const query = `query ($owner: String!, $name: String!, $environment: String!) {
    repository(owner: $owner, name: $name) {
      deployments(environments: [$environment], first: 20, orderBy: {field: CREATED_AT, direction: DESC}) {
        nodes { commitOid state }
      }
    }
  }`
  return api(['graphql', '--input', '-'], {
    query,
    variables: { owner, name, environment },
  }).data.repository.deployments.nodes.find(({ state }) => state === 'ACTIVE')?.commitOid
}

const check = () => {
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref } = process.env
  const main = event === 'push' && ref === 'refs/heads/main'
  // A pull request checks out its merge into the base, whose first parent is that base.
  const base = event === 'pull_request' ? 'HEAD^1' : main ? ask(lastChecked) : undefined
  const { everything, checks, deploys } = affectedBy(touchedSince(base))
  const code = checks.filter((directory) => !site.includes(directory))
  // An image that never reached staging is built again, or staging would have none to run.
  const undeployed = (environment) =>
    main &&
    affectedBy(touchedSince(ask(() => lastDeployed(environment)))).deploys(deployments[environment])
  process.stdout.write(
    everything === undefined
      ? `Affected since ${base}: ${checks.join(', ') || 'no package'}\n`
      : `Everything is affected: ${everything}\n`,
  )
  return {
    everything: everything !== undefined,
    code: code.length > 0,
    tests:
      everything === undefined
        ? ['--passWithNoTests', ...code.map((directory) => `${directory}/`)].join(' ')
        : '',
    site: site.some((directory) => checks.includes(directory)),
    catalog: checks.includes('packages/discord-catalog'),
    cli: deploys('apps/cli'),
    images: JSON.stringify(
      Object.keys(images).filter(
        (image) => deploys(deployments[images[image]]) || undeployed(images[image]),
      ),
    ),
  }
}

const deploy = (environment) => {
  const last = ask(() => lastDeployed(environment))
  const needed = affectedBy(touchedSince(last)).deploys(deployments[environment])
  process.stdout.write(
    needed
      ? `Deploying: ${environment} last succeeded with ${last ?? 'no known commit'}.\n`
      : `::notice::Nothing to deploy: staging runs ${last}, and nothing in ${environment} changed since.\n`,
  )
  return { deploy: needed }
}

const deployed = (environment) => {
  const { id } = api([`repos/${repository}/deployments`, '--input', '-'], {
    ref: git('rev-parse', 'HEAD'),
    environment,
    auto_merge: false,
    // This job already waited for what it needs, and its own check is still running.
    required_contexts: [],
  })
  api([`repos/${repository}/deployments/${id}/statuses`, '--input', '-'], { state: 'success' })
  return {}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, environment] = process.argv.slice(2)
  const run = { check, deploy, deployed }[mode]
  if (!run || (mode !== 'check' && !Object.hasOwn(deployments, environment)))
    throw new Error(`Unknown use of affected.mjs: ${process.argv.slice(2).join(' ')}`)
  const output = Object.entries(run(environment))
    .map(([key, value]) => `${key}=${value}\n`)
    .join('')
  process.stdout.write(output)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output)
}
