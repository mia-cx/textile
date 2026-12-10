import { expect, it } from 'vitest'
import { prepareScript } from '../src/bundle.ts'
import { makeIsolateHost } from '../src/isolate-host.ts'
import { withSecrets } from '../src/secrets.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }

it('hands a workflow the exact value it stored, a leading byte-order mark included', async () => {
  const value = '﻿key-with-a-bom'
  const outcome = await makeIsolateHost().run({
    botId: BOT.id,
    queue: BOT.id,
    botUser: BOT,
    modules: await prepareScript(
      "import { secrets } from 'textile'\nexport default () => secrets.get('KEY')",
    ),
    timeoutMs: 15_000,
    broker: withSecrets(
      async () => new Response(null, { status: 404 }),
      ['KEY'],
      async () => new Map([['KEY', value]]),
      [],
      () => {},
    ),
  })
  expect(outcome).toEqual({ outcome: 'completed', result: value, logs: [] })
})
