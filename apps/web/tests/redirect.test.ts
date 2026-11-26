import { describe, expect, it } from 'vitest'
import { ORIGIN, request } from './server.ts'

describe('the www redirect', () => {
  it.each([
    ['/'],
    ['/docs/voice?from=chat&from=docs'],
    ['/missing%20page?q=a%2Fb'],
    ['//another.example/p?q=1'],
  ])('moves www%s to the root domain before handling the path', async (path) => {
    const response = await request(`https://www.textile.cx${path}`)
    expect(response.status).toBe(301)
    expect(response.headers.get('location')).toBe(`${ORIGIN}${path}`)
  })

  it.each([ORIGIN, 'https://www.staging.example'])('%s is not redirected', async (origin) => {
    const response = await request(origin)
    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
  })
})
