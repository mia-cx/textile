import { expect, it } from 'vitest'
import { prepareScript } from '../src/bundle.ts'
import { makeIsolateHost } from '../src/isolate-host.ts'
import { withSecrets } from '../src/secrets.ts'

const BOT = { id: '345678901234567890', username: 'textile', discriminator: '0', bot: true }

/** Run `source` with secret KEY set to `value`. */
const runWithKey = async (source: string, value: string) =>
  makeIsolateHost().run({
    botId: BOT.id,
    queue: BOT.id,
    botUser: BOT,
    modules: await prepareScript(source),
    timeoutMs: 15_000,
    broker: withSecrets(
      async () => new Response(null, { status: 404 }),
      ['KEY'],
      async () => new Map([['KEY', value]]),
      [],
      () => {},
    ),
  })

it('hands a workflow the exact value it stored, a leading byte-order mark included', async () => {
  const value = '﻿key-with-a-bom'
  const outcome = await runWithKey(
    "import { secrets } from 'textile'\nexport default () => secrets.get('KEY')",
    value,
  )
  expect(outcome).toEqual({ outcome: 'completed', result: value, logs: [] })
})

it('redacts a secret from what the console prints, however deep and however escaped', async () => {
  const value = 'k3y-0ne\nk3y-\'tw0\' \\ "thr33"\u0085'
  const outcome = await runWithKey(
    `import { secrets } from 'textile'
export default async () => {
  const key = await secrets.get('KEY')
  const config = { list: [{ key }], map: new Map([[key, key]]), set: new Set([key]) }
  config.self = config
  console.log(config)
  console.log('%o', { a: { b: { c: { key } } } })
  console.log('%j', { a: { b: { c: { d: { e: { key } } } } } })
  console.log(JSON.stringify({ key }))
  console.error(new Error('failed with ' + key))
  return config.list[0].key === key && config.map.get(key) === key
}`,
    value,
  )
  if (outcome.outcome !== 'completed') throw new Error(JSON.stringify(outcome))
  // The agent's own objects keep the value.
  expect(outcome.result).toBe(true)
  const [config, inspected, json, stringified, error] = outcome.logs
  expect(config).toBe(`<ref *1> {
  list: [ { key: '[redacted]' } ],
  map: Map(1) { '[redacted]' => '[redacted]' },
  set: Set(1) { '[redacted]' },
  self: [Circular *1]
}`)
  expect(inspected).toContain("key: '[redacted]'")
  expect(json).toBe('{"a":{"b":{"c":{"d":{"e":{"key":"[redacted]"}}}}}}')
  expect(stringified).toBe('{"key":"[redacted]"}')
  expect(error).toMatch(/^error: Error: failed with \[redacted\]\n {4}at /)
  expect(outcome.logs.join('\n')).not.toMatch(/k3y|tw0|thr33/)
})
