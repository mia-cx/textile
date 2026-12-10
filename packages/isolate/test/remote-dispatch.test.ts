import { expect, it } from 'vitest'
import { DATABASE_PATH, remoteDispatch } from '../src/dispatch.ts'

it('reaches the dispatch Worker through a service binding when given one', async () => {
  const sent: Array<{ url: string; authorization: string | null; body: unknown }> = []
  const dispatch = remoteDispatch({
    url: 'https://dispatch.internal/',
    secret: 'the-secret',
    fetch: async (request) => {
      sent.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
        body: await request.json(),
      })
      return Response.json({ rows: [], meta: {} })
    },
  })
  await dispatch.query({ botId: '345678901234567890', sql: 'SELECT 1', params: [] })
  expect(sent).toEqual([
    {
      url: `https://dispatch.internal${DATABASE_PATH}`,
      authorization: 'Bearer the-secret',
      body: { botId: '345678901234567890', sql: 'SELECT 1', params: [] },
    },
  ])
})
