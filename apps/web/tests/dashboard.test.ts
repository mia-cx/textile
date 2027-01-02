import { afterEach, describe, expect, it } from 'vitest'
import { SESSION_COOKIE, seal } from '../src/lib/server/session.ts'
import { AUTH_ORIGIN, env, request, SESSION_KEY } from './server.ts'

const TOKEN = 'auth-server-access-token'

const BOTS = [
  {
    id: '345678901234567890',
    name: 'Solum',
    avatarUrl: 'https://cdn.discordapp.com/embed/avatars/1.png',
    running: true,
    refused: false,
    role: 'manage',
  },
  {
    id: '345678901234567891',
    name: null,
    avatarUrl: 'https://cdn.discordapp.com/embed/avatars/2.png',
    running: false,
    refused: true,
    role: 'manage',
  },
]

/** A change the fake API received: its path and JSON body. */
const changes: Array<{ path: string; body: unknown }> = []

/**
 * The auth server's dashboard API, behind the `AUTH` binding: it knows only `TOKEN`, lists `bots` for it, and answers
 * each other path in `answers`, a `Response` as it is. A POST is recorded in `changes`. Anything else isn't there.
 */
const authServer = (bots: ReadonlyArray<unknown>, answers: Record<string, unknown> = {}) => {
  const paths: Record<string, unknown> = { bots: { bots }, ...answers }
  env.AUTH = {
    fetch: async (input, init) => {
      const url = new URL(input)
      const path = url.pathname.replace('/api/dashboard/', '')
      const answer = paths[path]
      if (url.origin !== AUTH_ORIGIN || answer === undefined)
        return Response.json({ error: 'not_found' }, { status: 404 })
      if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`)
        return Response.json({ error: 'invalid_token' }, { status: 401 })
      if (init?.method === 'POST') changes.push({ path, body: JSON.parse(String(init.body)) })
      return answer instanceof Response ? answer.clone() : Response.json(answer)
    },
  }
}

const [SOLUM] = BOTS as [(typeof BOTS)[number]]
const VIEWER = '234567890123456789'
const WORKFLOWS = {
  [`bots/${SOLUM.id}/workflows`]: {
    bot: SOLUM,
    workflows: {
      workflows: [
        {
          name: 'greeter',
          latestRevision: 3,
          enabled: {
            revision: 2,
            events: ['messageCreate'],
            route: `/workflows/${SOLUM.id}/greeter`,
            activity: null,
            schedules: ['0 9 * * *'],
            commands: ['/greet'],
            grants: { families: ['message'], operations: [], hosts: ['api.test'], agents: [] },
            secrets: ['WEBHOOK_KEY'],
            database: false,
          },
        },
        { name: 'retired', latestRevision: 1, enabled: null },
      ],
      changes: [
        {
          workflowName: null,
          action: 'write-database',
          revision: null,
          subject: 'INSERT INTO scores',
          actorId: VIEWER,
          via: 'dashboard',
          at: '2026-12-11T16:20:00.000Z',
        },
        {
          workflowName: 'greeter',
          action: 'cancel-schedule',
          revision: null,
          subject: 'remind',
          actorId: VIEWER,
          via: 'dashboard',
          at: '2026-12-11T16:15:00.000Z',
        },
        {
          workflowName: null,
          action: 'set-secret',
          revision: null,
          subject: 'WEBHOOK_KEY',
          actorId: '999999999999999999',
          via: 'agent',
          at: '2026-12-11T16:12:00.000Z',
        },
        {
          workflowName: 'greeter',
          action: 'enable',
          revision: 2,
          subject: null,
          actorId: VIEWER,
          via: 'agent',
          at: '2026-12-11T16:10:00.000Z',
        },
        {
          workflowName: 'retired',
          action: 'disable',
          revision: null,
          subject: null,
          actorId: '999999999999999999',
          via: null,
          at: '2026-12-11T15:00:00.000Z',
        },
      ],
    },
    runs: [
      {
        id: 8,
        workflowName: 'greeter',
        revision: 2,
        event: 'MESSAGE_CREATE',
        outcome: 'completed',
        error: null,
        receivedAt: '2026-12-11T16:31:00.000Z',
        finishedAt: '2026-12-11T16:31:00.084Z',
      },
      {
        id: 7,
        workflowName: 'greeter',
        revision: 2,
        event: 'MESSAGE_CREATE',
        outcome: 'threw',
        error: 'TypeError: nope',
        receivedAt: '2026-12-11T16:30:00.000Z',
        finishedAt: '2026-12-11T16:30:02.400Z',
        local: true,
      },
    ],
    secrets: [{ name: 'WEBHOOK_KEY', setAt: '2026-12-11T16:00:00.000Z' }],
    viewer: VIEWER,
  },
  [`bots/${SOLUM.id}/workflows/greeter`]: {
    revisions: [3, 2, 1].map((revision) => ({
      revision,
      publishedBy: revision === 3 ? '999999999999999999' : VIEWER,
      publishedAt: '2026-12-11T16:05:00.000Z',
      client: null,
    })),
    runs: [
      {
        id: 7,
        revision: 2,
        event: 'MESSAGE_CREATE',
        outcome: 'threw',
        error: 'TypeError: nope',
        logs: ['token [redacted]'],
        receivedAt: '2026-12-11T16:06:00.000Z',
        finishedAt: '2026-12-11T16:06:02.400Z',
      },
    ],
    schedules: [
      {
        id: 'sched-1',
        handler: 'remind',
        cron: null,
        dueAt: '2026-12-12T09:00:00.000Z',
        workflowName: 'greeter',
        payloadBytes: 42,
      },
    ],
    viewer: VIEWER,
  },
  [`bots/${SOLUM.id}/workflows/greeter/values`]: {
    values: [{ key: 'count', value: '{"n":3}' }],
    more: false,
  },
  [`bots/${SOLUM.id}/workflows/greeter/revisions/2`]: {
    revision: {
      revision: 2,
      publishedBy: VIEWER,
      publishedAt: '2026-12-11T16:05:00.000Z',
      client: 'Claude Code',
      source: "client.on('messageCreate', greet)",
      packages: ['ms@2.1.3'],
      events: ['messageCreate'],
      // Nothing of its commands, as central from before them answers.
      schedules: [],
      route: true,
      activity: false,
      grants: { families: ['message'], operations: [], hosts: ['api.test'], agents: [] },
      secrets: ['WEBHOOK_KEY'],
      database: false,
    },
  },
}

const signedIn = async (token = TOKEN) => ({
  cookie: `${SESSION_COOKIE}=${await seal(SESSION_KEY, SESSION_COOKIE, { token }, 3600)}`,
})

afterEach(() => {
  delete env.AUTH
  delete env.DASHBOARD
  changes.length = 0
})

it('lists the bots the signed-in person manages, with whether Textile runs each', async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS)
  const response = await request('/dashboard', { headers: await signedIn() })
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  const html = await response.text()
  expect(html).toContain('Solum')
  expect(html).toContain('Running')
  // Discord couldn't name it, and refused its token.
  expect(html).toContain('Unnamed bot')
  expect(html).toContain('345678901234567891')
  expect(html).toContain('Token refused')
  // The header's pill is Dashboard here, so signing out is on the page.
  expect(html).toMatch(
    /<form method="POST" action="\/logout"[^>]*>\s*<button[^>]*>Sign out<\/button>/,
  )
})

it('says a bot is Online only while every shard is ready, and lists each shard on its page', async () => {
  env.DASHBOARD = 'on'
  const page = async (shards: ReadonlyArray<string | null>) => {
    const bot = { ...SOLUM, shards }
    const path = `bots/${SOLUM.id}/workflows`
    authServer([bot], { [path]: { ...WORKFLOWS[path], bot } })
    const headers = await signedIn()
    const text = async (at: string) =>
      (await (await request(at, { headers })).text())
        .replace(/<!--.*?-->|<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
    return { list: await text('/dashboard'), bot: await text(`/dashboard/${SOLUM.id}`) }
  }
  const ready = await page(['ready', 'ready'])
  expect(ready.list).toMatch(/Solum 345678901234567890 Online/)
  expect(ready.bot).toMatch(/Shard 0 Ready Shard 1 Ready/)

  const partly = await page(['ready', 'resuming', null])
  expect(partly.list).toMatch(/Solum 345678901234567890 Running/)
  expect(partly.bot).toMatch(/Shard 0 Ready Shard 1 Resuming Shard 2 Unknown/)
})

it('keeps a bot online or lets it go offline, and says so when its workflows keep it online', async () => {
  env.DASHBOARD = 'on'
  const headers = { ...(await signedIn()), origin: 'https://textile.cx' }
  const path = `bots/${SOLUM.id}/workflows`
  const at = `/dashboard/${SOLUM.id}`
  const show = async (bot: object, workflows: ReadonlyArray<unknown>) => {
    const answer = { ...WORKFLOWS[path], bot, workflows: { workflows, changes: [] } }
    const done = { done: true }
    authServer([bot], {
      [path]: answer,
      [`bots/${SOLUM.id}/keep-online`]: done,
      [`bots/${SOLUM.id}/go-offline`]: done,
    })
    return (await request(at, { headers })).text()
  }

  const stopped = await show({ ...SOLUM, running: false, shards: [], kept: false }, [])
  expect(stopped).toContain('Keep online')
  expect(stopped).not.toContain('Let go offline')
  const kept = await show({ ...SOLUM, shards: ['ready'], kept: true }, [])
  expect(kept).not.toContain('Keep online')
  expect(kept).toContain('Let go offline')

  for (const action of ['keepOnline', 'goOffline'])
    expect(
      (await request(`${at}?/${action}`, { method: 'POST', headers, body: new FormData() })).status,
    ).toBe(200)
  expect(changes.map((change) => change.path)).toEqual([
    `bots/${SOLUM.id}/keep-online`,
    `bots/${SOLUM.id}/go-offline`,
  ])

  const enabled = {
    revision: 1,
    events: ['messageCreate'],
    route: null,
    schedules: [],
  }
  const held = await show(SOLUM, [{ name: 'greeter', latestRevision: 1, enabled }])
  expect(held).toContain('Enabled workflows keep it online.')
  expect(held).not.toContain('Let go offline')
  // Someone who may only look gets no buttons.
  expect(await show({ ...SOLUM, role: 'view' }, [])).not.toContain('Let go offline')
})

it('tells someone with no bots yet how to bring one', async () => {
  env.DASHBOARD = 'on'
  authServer([])
  const html = await (await request('/dashboard', { headers: await signedIn() })).text()
  expect(html).toContain('No bots yet')
  expect(html).toContain('href="/docs/connecting/"')
})

it('sends someone signed out, or whose sign-in the auth server refuses, to sign in', async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS)
  const signedOut = await request('/dashboard')
  expect(signedOut.status).toBe(303)
  expect(signedOut.headers.get('location')).toBe('/login')

  const stale = await request('/dashboard', { headers: await signedIn('an-expired-token') })
  expect(stale.status).toBe(303)
  expect(stale.headers.get('location')).toBe('/login')
  // The refused session is dropped, so signing in starts afresh.
  expect(stale.headers.getSetCookie().join()).toContain(`${SESSION_COOKIE}=;`)
})

it("lists a bot's workflows, with what runs and what sets each off", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const html = await (await request(`/dashboard/${SOLUM.id}`, { headers: await signedIn() })).text()
  expect(html).toContain('Solum')
  expect(html).toContain(`href="/dashboard/${SOLUM.id}/workflows/greeter"`)
  expect(html).toContain('2 running')
  expect(html).toContain('3 not enabled')
  expect(html).toContain('messageCreate, cron 0 9 * * *')
  expect(html).toMatch(/Disabled/)
})

it("shows a bot's newest runs on its overview and every one under Runs, flagging those that failed", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const tab = async (path: string) =>
    (await request(`/dashboard/${SOLUM.id}${path}`, { headers: await signedIn() })).text()
  const overview = await tab('')
  // One of the two newest runs failed, flagged, and the last ran at 16:31.
  const text = overview.replace(/<!--.*?-->|<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  expect(text).toContain('Failed runs 1 of the last 2')
  expect(overview).toMatch(/<dd data-failed/)
  expect(text).toContain('Last run Dec 11, 16:31 UTC')
  const runs = await tab('/runs')
  expect(runs).toContain('Threw')
  expect(runs).toContain('TypeError: nope')
  expect(runs).toContain('84 ms')
  // One of them ran its developer's code, not the revision's.
  expect(runs.match(/2, local code/g)).toHaveLength(1)
  expect(runs).toContain(`href="/dashboard/${SOLUM.id}/workflows/greeter"`)
})

it("shows a workflow's running revision's source, who published each revision, and its runs' logs", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const html = await (
    await request(`/dashboard/${SOLUM.id}/workflows/greeter`, { headers: await signedIn() })
  ).text()
  // The running revision is the one shown, ringed among the kept ones.
  expect(html).toMatch(/aria-current="page"[^>]*>\s*Revision 2/)
  expect(html).toContain('href="?revision=3"')
  expect(html).toMatch(/Published by you(?:<!--\S*-->)? through <bdi>Claude Code<\/bdi>/)
  expect(html).toContain('ms@2.1.3')
  // What sets it off, and that anyone can reach it, for whoever is about to run it.
  expect(html).toMatch(/Events<\/dt>\s*<dd[^>]*>messageCreate</)
  expect(html).toMatch(/Public<\/dt>\s*<dd[^>]*>HTTP route</)
  expect(html).toContain('greet')
  expect(html).toContain('Threw')
  expect(html).toContain('MESSAGE_CREATE')
  expect(html).toContain('2.4 s')
  expect(html).toContain('TypeError: nope')
  expect(html).toContain('token [redacted]')
})

it("is 404 for a bot or workflow the person can't see", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const headers = await signedIn()
  expect((await request('/dashboard/999999999999999999', { headers })).status).toBe(404)
  expect((await request(`/dashboard/${SOLUM.id}/workflows/missing`, { headers })).status).toBe(404)
})

describe("a workflow's controls", () => {
  const greeter = `bots/${SOLUM.id}/workflows/greeter`
  /** A form posted to the workflow page's `action`, as the browser posts it. */
  const post = async (action: string, fields: Record<string, string> = {}) =>
    request(`/dashboard/${SOLUM.id}/workflows/greeter?/${action}`, {
      method: 'POST',
      headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
      body: new URLSearchParams(fields),
    })

  it('offers to roll back to an older revision, and runs it', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, {
      ...WORKFLOWS,
      [`${greeter}/revisions/1`]: {
        revision: { ...WORKFLOWS[`${greeter}/revisions/2`]?.revision, revision: 1 },
      },
      [`${greeter}/enable`]: { done: 'enable' },
    })
    const page = await (
      await request(`/dashboard/${SOLUM.id}/workflows/greeter?revision=1`, {
        headers: await signedIn(),
      })
    ).text()
    expect(page).toContain('Roll back to revision 1')
    // The running one has nothing to run.
    const running = await (
      await request(`/dashboard/${SOLUM.id}/workflows/greeter`, { headers: await signedIn() })
    ).text()
    expect(running).not.toContain('revision 2</button>')

    const ran = await post('enable', { revision: '1' })
    expect(ran.status).toBe(200)
    expect(await ran.text()).toContain('Revision 1 is running.')
    expect(changes).toEqual([{ path: `${greeter}/enable`, body: { revision: 1 } }])
  })

  it("says why a rollback didn't happen, in the auth server's words", async () => {
    env.DASHBOARD = 'on'
    const why =
      'Revision 3 of workflow greeter was not enabled. Revision 2 stays enabled and running.'
    authServer(BOTS, {
      ...WORKFLOWS,
      [`${greeter}/enable`]: Response.json({ error: why }, { status: 422 }),
    })
    const refused = await post('enable', { revision: '3' })
    expect(refused.status).toBe(422)
    expect(await refused.text()).toContain(why)
  })

  it('disables, and deletes back to the bot', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, {
      ...WORKFLOWS,
      [`${greeter}/disable`]: { done: 'disable' },
      [`${greeter}/delete`]: { done: 'delete' },
    })
    expect(await (await post('disable')).text()).toContain('Disabled. Its revisions stay.')
    const deleted = await post('delete')
    expect(deleted.status).toBe(303)
    expect(deleted.headers.get('location')).toBe(`/dashboard/${SOLUM.id}`)
    expect(changes.map(({ path }) => path)).toEqual([`${greeter}/disable`, `${greeter}/delete`])
  })

  it('warns of commands Discord may still show, as a change that is done', async () => {
    env.DASHBOARD = 'on'
    const warnings = ['Discord may still show /greet. Textile tries again.']
    authServer(BOTS, {
      ...WORKFLOWS,
      [`${greeter}/disable`]: { done: 'disable', warnings },
      [`${greeter}/delete`]: { done: 'delete', warnings },
    })
    const disabled = await post('disable')
    expect(disabled.status).toBe(200)
    const html = await disabled.text()
    expect(html).toContain('Disabled. Its revisions stay.')
    expect(html).toContain(`Warning: ${warnings[0]}`)

    const location = (await post('delete')).headers.get('location') ?? ''
    const bot = await request(location, { headers: await signedIn() })
    expect(await bot.text()).toContain('Warning: Discord may still show its commands.')
  })
})

describe("a workflow's data", () => {
  const greeter = `bots/${SOLUM.id}/workflows/greeter`
  const post = async (path: string, action: string, fields: Record<string, string>) =>
    request(`${path}?/${action}`, {
      method: 'POST',
      headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
      body: new URLSearchParams(fields),
    })

  it('shows its route, schedules, and stored values', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, WORKFLOWS)
    const html = await (
      await request(`/dashboard/${SOLUM.id}/workflows/greeter`, { headers: await signedIn() })
    ).text()
    // Central serves routes on the auth server's origin.
    expect(html).toContain(`${AUTH_ORIGIN}/workflows/${SOLUM.id}/greeter`)
    expect(html).toContain('remind')
    expect(html).toContain('42 bytes of payload')
    expect(html).toContain('count')
    // Opened to edit, the value is pretty JSON.
    expect(html).toContain('"n": 3')
  })

  it('stores and deletes values, keeping what was typed when refused', async () => {
    env.DASHBOARD = 'on'
    const why = 'A stored value is JSON: a string needs quotes, as in "hello".'
    authServer(BOTS, {
      ...WORKFLOWS,
      [`${greeter}/values/set`]: Response.json({ error: why }, { status: 422 }),
      [`${greeter}/values/delete`]: { done: 'delete-value' },
    })
    const page = `/dashboard/${SOLUM.id}/workflows/greeter`
    const refused = await post(page, 'setValue', { key: 'greeting', value: 'hello' })
    expect(refused.status).toBe(422)
    const html = await refused.text()
    expect(html).toContain('a string needs quotes')
    expect(html).toMatch(/<textarea[^>]*id="new-value"[^>]*>hello<\/textarea>/)
    expect(await (await post(page, 'deleteValue', { key: 'count' })).text()).toContain(
      'count is deleted.',
    )
    expect(changes).toEqual([
      { path: `${greeter}/values/set`, body: { key: 'greeting', value: 'hello' } },
      { path: `${greeter}/values/delete`, body: { key: 'count' } },
    ])
  })

  it('cancels a schedule', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { ...WORKFLOWS, [`${greeter}/schedules/cancel`]: { done: 'cancel-schedule' } })
    const cancelled = await post(`/dashboard/${SOLUM.id}/workflows/greeter`, 'cancelSchedule', {
      id: 'sched-1',
    })
    expect(await cancelled.text()).toContain('Cancelled. It won’t run.')
    expect(changes).toEqual([{ path: `${greeter}/schedules/cancel`, body: { id: 'sched-1' } }])
  })

  it("lists the bot's secrets by name, and sets one", async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { ...WORKFLOWS, [`bots/${SOLUM.id}/secrets/set`]: { done: 'set-secret' } })
    const page = `/dashboard/${SOLUM.id}/secrets`
    const html = await (await request(page, { headers: await signedIn() })).text()
    expect(html).toContain('WEBHOOK_KEY')
    const set = await post(page, 'setSecret', { name: 'API_KEY', value: 'private' })
    const answer = await set.text()
    expect(answer).toContain('API_KEY is set.')
    // The value goes to the auth server, and never back to the page.
    expect(answer).not.toContain('private')
    expect(changes).toEqual([
      { path: `bots/${SOLUM.id}/secrets/set`, body: { name: 'API_KEY', value: 'private' } },
    ])
  })
})

it('lets a repository deploy with at most what is typed, starting from what the bot runs now', async () => {
  env.DASHBOARD = 'on'
  const path = `bots/${SOLUM.id}/repositories`
  const refusal = Response.json({ error: 'Unknown family "massage".' }, { status: 422 })
  const answers = { ...WORKFLOWS, [path]: { repositories: [], viewer: VIEWER } }
  authServer(BOTS, { ...answers, [`${path}/trust`]: refusal })
  const page = `/dashboard/${SOLUM.id}/deploys`
  const html = await (await request(page, { headers: await signedIn() })).text()
  expect(html).toMatch(/name="hosts"[^>]*value="api\.test"/)
  expect(html).toMatch(/name="secrets"[^>]*value="WEBHOOK_KEY"/)
  // Its running workflow declares a command.
  expect(html).toMatch(/name="operations"[^>]*value="create_application_command"/)
  // Its running workflow answers an HTTP route.
  expect(html).toMatch(/name="public" checked/)

  const typed = {
    repository: 'octo/bot',
    branch: 'main',
    workflow: 'deploy.yml',
    families: 'message, massage',
    operations: '',
    hosts: 'api.test',
    agents: '',
    secrets: '',
    database: 'on',
  }
  const answer = await request(`${page}?/trust`, {
    method: 'POST',
    headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
    body: new URLSearchParams(typed),
  })
  const refused = await answer.text()
  expect(refused).toContain('Unknown family')
  expect(refused).toMatch(/name="families"[^>]*value="message, massage"/)
  expect(changes).toEqual([
    {
      path: `${path}/trust`,
      body: {
        repository: 'octo/bot',
        branch: 'main',
        workflow: 'deploy.yml',
        limit: {
          grants: {
            families: ['message', 'massage'],
            operations: [],
            hosts: ['api.test'],
            agents: [],
          },
          secrets: [],
          database: true,
          public: false,
        },
      },
    },
  ])
})

it("lists a bot's recent changes in words, saying who made each and where", async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, WORKFLOWS)
  const html = await (await request(`/dashboard/${SOLUM.id}`, { headers: await signedIn() })).text()
  expect(html).toContain('You ran INSERT INTO scores in the database from the dashboard')
  expect(html).toContain('You cancelled a scheduled call to remind in greeter from the dashboard')
  expect(html).toContain('999999999999999999 set secret WEBHOOK_KEY through an agent')
  expect(html).toContain('You enabled revision 2 of greeter through an agent')
  // A change from before sources were recorded says none.
  expect(html).toMatch(/999999999999999999 disabled retired</)
})

it('shows a change of a kind only newer code knows, as after a rollback', async () => {
  env.DASHBOARD = 'on'
  const newer = {
    workflowName: null,
    action: 'a-newer-kind',
    revision: null,
    subject: 'something',
    actorId: VIEWER,
    via: 'dashboard',
    at: '2026-12-11T16:20:00.000Z',
  }
  const changes = [newer, { ...newer, workflowName: 'greeter', via: 'agent' }]
  const path = `bots/${SOLUM.id}/workflows`
  authServer(BOTS, { [path]: { ...WORKFLOWS[path], workflows: { workflows: [], changes } } })
  const page = await request(`/dashboard/${SOLUM.id}`, { headers: await signedIn() })
  expect(page.status).toBe(200)
  const html = await page.text()
  expect(html).toMatch(/You made a change from the dashboard</)
  expect(html).toMatch(/You made a change to greeter through an agent</)
})

it('replaces the bot’s token, only with this bot’s, never sending it back to the page', async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, { ...WORKFLOWS, tokens: { botId: SOLUM.id } })
  const replaced = await request(`/dashboard/${SOLUM.id}/settings?/replaceToken`, {
    method: 'POST',
    headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
    body: new URLSearchParams({ token: 'the-new-token' }),
  })
  const html = await replaced.text()
  expect(html).toContain('bringing the bot online with the new token')
  expect(html).not.toContain('the-new-token')
  expect(changes).toEqual([{ path: 'tokens', body: { token: 'the-new-token', bot: SOLUM.id } }])
})

it('adds a bot by its token, saying it lists once online, keeping a refused token off the page', async () => {
  env.DASHBOARD = 'on'
  const add = async () =>
    request('/dashboard?/addBot', {
      method: 'POST',
      headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
      body: new URLSearchParams({ token: 'a-bot-token' }),
    })
  // A bot not yet listed: a bot host hasn't stored its token, so its page would 404 for now.
  authServer(BOTS, { tokens: { botId: '345678901234567999' } })
  const fresh = await (await add()).text()
  expect(fresh).toContain('appears here once Textile brings it online')
  expect(fresh).not.toContain('a-bot-token')
  // One already listed, whose token was replaced, can be opened at once.
  authServer(BOTS, { tokens: { botId: SOLUM.id } })
  expect(await (await add()).text()).toContain(`href="/dashboard/${SOLUM.id}"`)
  authServer(BOTS, {
    tokens: Response.json({ error: 'Discord refused that token.' }, { status: 422 }),
  })
  const refused = await (await add()).text()
  expect(refused).toContain('Discord refused that token.')
  expect(refused).not.toContain('a-bot-token')
})

it('shows a bot to someone Read-only on its team without a control to change it', async () => {
  env.DASHBOARD = 'on'
  const botPath = `bots/${SOLUM.id}/workflows`
  const viewer = { ...WORKFLOWS[botPath], bot: { ...SOLUM, role: 'view' } }
  authServer(BOTS, { ...WORKFLOWS, [botPath]: viewer })
  const tab = async (path: string) =>
    (await request(`/dashboard/${SOLUM.id}${path}`, { headers: await signedIn() })).text()
  expect(await tab('')).toContain('Read-only role')
  const secrets = await tab('/secrets')
  expect(secrets).toContain('WEBHOOK_KEY')
  expect(secrets).not.toContain('Set secret')
  expect(secrets).not.toContain('?/deleteSecret')
  expect(await tab('/settings')).not.toContain('?/replaceToken')
  const workflow = await (
    await request(`/dashboard/${SOLUM.id}/workflows/greeter`, { headers: await signedIn() })
  ).text()
  expect(workflow).toContain('Read-only role')
  // The source, runs, and stored values still show.
  expect(workflow).toContain('greet')
  expect(workflow).toContain('"n": 3')
  for (const control of ['?/disable', '?/enable', '?/delete', '?/setValue', '?/cancelSchedule'])
    expect(workflow).not.toContain(control)
})

describe("a bot's database", () => {
  const database = `bots/${SOLUM.id}/database`
  const page = `/dashboard/${SOLUM.id}/database`
  const ran = (rows: ReadonlyArray<Record<string, unknown>>, rowsWritten = 0) => ({
    ran: true,
    statements: [
      { rows, rowCount: rows.length, rowsRead: rows.length, rowsWritten, durationMs: 2 },
    ],
  })
  const DATABASE = {
    ...WORKFLOWS,
    [database]: {
      tables: [{ name: 'scores', sql: 'CREATE TABLE scores (player TEXT, score INTEGER)' }],
    },
    [`${database}/tables/scores`]: { rows: [{ player: 'mia', score: 3, note: null }], more: false },
  }
  const post = async (action: string, fields: Record<string, string>) =>
    request(`${page}?/${action}`, {
      method: 'POST',
      headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
      body: new URLSearchParams(fields),
    })

  it('lists its tables, and a table’s schema and rows, NULL in words', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, DATABASE)
    const html = await (await request(`${page}?table=scores`, { headers: await signedIn() })).text()
    expect(html).toMatch(/aria-current="page"[^>]*>scores/)
    expect(html).toContain('CREATE')
    expect(html).toMatch(/<th scope="col"[^>]*>player<\/th>/)
    expect(html).toContain('mia')
    expect(html).toContain('NULL')
    // The last page offers no Next.
    expect(html).not.toContain('>Next</a>')
    expect(html).not.toContain('These are the first')
  })

  it('says when the database has more tables than it lists', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { ...DATABASE, [database]: { tables: [{ name: 'a', sql: '' }], more: true } })
    const html = await (await request(page, { headers: await signedIn() })).text()
    expect(html).toContain('These are the first 1 tables.')
  })

  it('offers Next only while more rows follow, and a way back from a page past the end', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, {
      ...DATABASE,
      [`${database}/tables/scores`]: { rows: [{ player: 'mia', score: 3 }], more: true },
    })
    const more = await (await request(`${page}?table=scores`, { headers: await signedIn() })).text()
    expect(more).toContain('offset=50')
    authServer(BOTS, { ...DATABASE, [`${database}/tables/scores`]: { rows: [], more: false } })
    const past = await (
      await request(`${page}?table=scores&offset=100`, { headers: await signedIn() })
    ).text()
    expect(past).toContain('No rows this far.')
    expect(past).toContain('offset=50')
    expect(past).toContain('>Previous</a>')
  })

  it("says why, in the database's words, when it can't be read", async () => {
    env.DASHBOARD = 'on'
    const why = 'This bot has no database yet. A workflow published with database: true creates it.'
    authServer(BOTS, { ...WORKFLOWS, [database]: Response.json({ error: why }, { status: 422 }) })
    expect(await (await request(page, { headers: await signedIn() })).text()).toContain(
      'This bot has no database yet.',
    )
  })

  it('previews a write, and runs it only with its token', async () => {
    env.DASHBOARD = 'on'
    const insert = "INSERT INTO scores VALUES ('sam', 1)"
    authServer(BOTS, {
      ...DATABASE,
      [`${database}/query`]: {
        ran: false,
        sql: insert,
        params: [],
        database: 'textile-bot',
        previewToken: 'preview-1',
        expiresAt: '2026-12-11T19:00:00.000Z',
      },
    })
    const preview = await (await post('query', { sql: insert })).text()
    expect(preview).toContain('This write changes nothing until you run it.')
    expect(preview).toContain('textile-bot')
    expect(preview).toContain('value="preview-1"')
    expect(preview).toContain('Run this write')
    await post('commit', { sql: insert, previewToken: 'preview-1' })
    expect(changes).toEqual([
      { path: `${database}/query`, body: { sql: insert } },
      { path: `${database}/query`, body: { sql: insert, previewToken: 'preview-1' } },
    ])
  })

  it('shows what a read returned', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { ...DATABASE, [`${database}/query`]: ran([{ total: 42 }]) })
    const html = await (await post('query', { sql: 'SELECT count(*) AS total FROM scores' })).text()
    expect(html).toMatch(/<th scope="col"[^>]*>total<\/th>/)
    expect(html).toContain('42')
    expect(html).toContain('read 1 · wrote 0')
  })
})

it("isn't there where the auth server has no dashboard", async () => {
  authServer(BOTS)
  expect((await request('/dashboard', { headers: await signedIn() })).status).toBe(404)
})

it('signs out someone whose access was taken away, and says so', async () => {
  env.DASHBOARD = 'on'
  authServer(BOTS, { bots: Response.json({ error: 'access_denied' }, { status: 403 }) })
  const response = await request('/dashboard', { headers: await signedIn() })
  expect(response.headers.getSetCookie().join()).toMatch(
    new RegExp(`${SESSION_COOKIE}=;.*Max-Age=0`),
  )
  const landed = await request(response.headers.get('location') ?? '')
  expect(await landed.text()).toContain('You no longer have access')
})

describe('the invites page', () => {
  const page = async () =>
    (await request('/dashboard/invites', { headers: await signedIn() })).text()

  it('shows the person their link and how many invites they have left, and replaces it', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, {
      invite: { code: 'the-code', left: 3, limit: 5 },
      'invite/replace': { done: 'replace-invite' },
    })
    const html = await page()
    expect(html).toContain('value="https://textile.cx/invite/the-code"')
    expect(html).toContain('3 of 5 left')
    const replaced = await request('/dashboard/invites?/replace', {
      method: 'POST',
      headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
      body: new URLSearchParams(),
    })
    expect(await replaced.text()).toContain('Your old link no longer works.')
    expect(changes).toEqual([{ path: 'invite/replace', body: {} }])
  })

  it('offers no link once every invite is used', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { invite: { code: 'the-code', left: 0, limit: 5 } })
    const html = await page()
    expect(html).toContain("You've used all your invites.")
    expect(html).not.toContain('Copy link')
  })
})

describe('the agents page', () => {
  const AGENTS = {
    agents: [
      {
        id: 'grant-1',
        name: 'Claude <b>Code</b>',
        connectedAt: '2026-12-11T16:05:00.000Z',
        lastUsedAt: '2026-12-12T09:30:00.000Z',
        // The second is one the person doesn't manage anymore, so only its ID is known.
        bots: [SOLUM.id, '999999999999999999'],
      },
      {
        id: 'grant-2',
        name: 'Codex',
        connectedAt: '2026-12-11T16:05:00.000Z',
        lastUsedAt: null,
        bots: [],
      },
    ],
  }
  const page = async () =>
    (await request('/dashboard/agents', { headers: await signedIn() })).text()

  it('lists each agent with the bots it used and when, its own name never read as markup', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { agents: AGENTS })
    const html = await page()
    expect(html).toContain('Claude &lt;b>Code&lt;/b>')
    expect(html).toContain('Solum, 999999999999999999')
    expect(html).toContain('Dec 12, 09:30 UTC')
    expect(html).toContain('No bots')
    expect(html).toContain('Never used')
  })

  it('tells someone with no agents how to connect one', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { agents: { agents: [] } })
    const html = await page()
    expect(html).toContain('No agents yet')
    expect(html).toContain('href="/docs/connecting/"')
  })

  it('asks before revoking an agent, by name, then revokes that one', async () => {
    env.DASHBOARD = 'on'
    authServer(BOTS, { agents: AGENTS, 'agents/grant-2/revoke': { done: 'revoke-agent' } })
    expect(await page()).toContain('>Revoke <bdi>Codex</bdi>?</h2>')
    const revoked = await request('/dashboard/agents?/revoke', {
      method: 'POST',
      headers: { ...(await signedIn()), origin: 'https://textile.cx', accept: 'text/html' },
      body: new URLSearchParams({ id: 'grant-2', name: 'Codex' }),
    })
    expect(await revoked.text()).toContain('Codex is revoked.')
    expect(changes).toEqual([{ path: 'agents/grant-2/revoke', body: {} }])
  })
})

it('shows how much Textile is used, now and by day, and nothing but a missing page where central has none', async () => {
  env.DASHBOARD = 'on'
  const page = async (usage?: object) => {
    authServer([], usage === undefined ? {} : { usage })
    const response = await request('/dashboard/usage', { headers: await signedIn() })
    const html = await response.text()
    return {
      status: response.status,
      html,
      text: html.replace(/<!--.*?-->|<[^>]+>/g, ' ').replace(/\s+/g, ' '),
    }
  }
  const day = (date: string, runs: number) => ({ day: date, totals: { activeDay: 4, runs } })
  const shown = await page({
    now: { peopleWithAccess: 12, runs: 1_000 },
    days: [day('2026-12-29', 100), day('2026-12-31', 300), day('2027-01-01', 950)],
  })
  expect(shown.status).toBe(200)
  expect(shown.text).toMatch(/People with access 12 /)
  expect(shown.text).toMatch(/Workflow runs so far 1,000/)
  // No waitlist here, so nothing is said of one.
  expect(shown.text).not.toContain('Waitlist')
  // Each day's runs, and none for a day whose day before is missing.
  expect(shown.text).toMatch(/Jan 1 4 650 Dec 31 4 – Dec 29 4 –/)

  expect((await page({ now: { runs: 0 }, days: [] })).text).toMatch(/No data yet/)

  const refused = await page()
  const missing = await request('/dashboard/nothing-here', { headers: await signedIn() })
  expect(refused.status).toBe(404)
  expect(missing.status).toBe(404)
  expect(refused.html).toContain('Page not found')
  expect(refused.html).not.toContain('Usage')
})
