/**
 * `response`, which no page may show in a frame, not even one on a sibling host, whose frames would carry the session
 * cookie. The Worker's entry applies it, so it covers the docs and other static files, which never reach the hooks.
 */
export function unframed(response: Response): Response {
  // A static file's headers can't be changed in place.
  const answer = new Response(response.body, response)
  answer.headers.append('content-security-policy', "frame-ancestors 'none'")
  return answer
}
