import { DiscordApiError, DiscordRateLimitError } from '@textile/core'
import { Effect } from 'effect'
import { expect, it } from 'vitest'
import { fromRemoteCall, type RemoteCall, remoteAnswer, remoteDiscordRest } from '../src/remote.ts'

/** A broker that answers every call with `answer`, as structured clone would carry it. */
const brokerAnswering = (answer: ReturnType<typeof remoteAnswer>) => {
  const received: Array<RemoteCall> = []
  const client = remoteDiscordRest(async (call) => {
    received.push(structuredClone(call))
    return structuredClone(answer)
  })
  return { client, received }
}

it("carries a call's query across, and fails with the broker's error as the error it was", async () => {
  const limited = new DiscordRateLimitError({
    message: 'Slow down.',
    retryAfterMs: 1500,
    global: false,
  })
  const { client, received } = brokerAnswering(remoteAnswer({ ok: false, error: limited }))
  const failed = await Effect.runPromise(
    Effect.flip(
      client.request({
        method: 'GET',
        route: '/guilds/1/members',
        query: new URLSearchParams([
          ['limit', '5'],
          ['after', '0'],
        ]),
        operationFamily: 'member',
      }),
    ),
  )
  expect(failed).toBeInstanceOf(DiscordRateLimitError)
  expect(failed).toMatchObject({ retryAfterMs: 1500, global: false })
  const [call] = received
  if (call === undefined) throw new Error('The broker received nothing')
  expect(fromRemoteCall(call).query?.toString()).toBe('limit=5&after=0')
})

it('answers with what Discord answered', async () => {
  const { client } = brokerAnswering(remoteAnswer({ ok: true, value: { id: '1' } }))
  expect(
    await Effect.runPromise(
      client.request({ method: 'GET', route: '/users/@me', operationFamily: 'user' }),
    ),
  ).toEqual({ id: '1' })
})

it('fails a call the broker never answered as a retryable 503', async () => {
  const client = remoteDiscordRest(() => Promise.reject(new Error('Durable Object reset')))
  const failed = await Effect.runPromise(
    Effect.flip(client.request({ method: 'GET', route: '/users/@me', operationFamily: 'user' })),
  )
  expect(failed).toBeInstanceOf(DiscordApiError)
  expect(failed).toMatchObject({ httpStatus: 503, retryable: true })
})
