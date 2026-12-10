import { describe, expect, it } from 'vitest'
import { activityFiles } from '../src/activities.ts'

describe('activityFiles', () => {
  it('stores text and base64 files under rooted paths', () => {
    expect(
      activityFiles({ 'index.html': '<p>hi</p>', '/img/dot.png': { base64: 'iVBORw==' } }),
    ).toEqual({
      files: [
        { path: '/img/dot.png', contentType: 'image/png', base64: 'iVBORw==' },
        { path: '/index.html', contentType: 'text/html; charset=utf-8', base64: 'PHA+aGk8L3A+' },
      ],
    })
  })

  it.each([
    ['no index.html, which Discord opens', { 'main.js': '' }, 'needs index.html'],
    [
      'a path out of the Activity',
      { 'index.html': '', '../secret': '' },
      'none starting with a dot',
    ],
    ['a dot file', { 'index.html': '', '.env': '' }, 'none starting with a dot'],
    [
      'a file where the API answers',
      { 'index.html': '', 'api/token': '' },
      'reach the fetch handler',
    ],
    ['one path given twice', { 'index.html': '', '/index.html': '' }, 'same path'],
    ['base64 that is not', { 'index.html': { base64: 'not base64!' } }, 'not valid'],
  ])('refuses %s', (_, given, reason) => {
    expect(activityFiles(given)).toEqual({ refusal: expect.stringContaining(reason) })
  })
})
