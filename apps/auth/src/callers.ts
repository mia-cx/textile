/** What keeps one caller from making any number of sign-in requests, most of which ask Discord. */

const IPV6_GROUPS = 8
/** The first half of an IPv6 address, which names the network one caller usually has to itself. */
const NETWORK_GROUPS = 4

/** What `address` counts as: itself, or for IPv6 its /64, all of whose addresses one caller can use. */
export const callerAt = (address: string) => {
  if (!address.includes(':')) return address
  const [head = '', tail] = address.split('::')
  const groupsOf = (part: string) => (part === '' ? [] : part.split(':'))
  const first = groupsOf(head)
  const last = groupsOf(tail ?? '')
  const zeros = Array<string>(IPV6_GROUPS - first.length - last.length).fill('0')
  return [...first, ...zeros, ...last]
    .slice(0, NETWORK_GROUPS)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(':')
}

/** How long a caller past the limit is told to wait: the limit's period, in seconds. */
const RETRY_AFTER = '60'

/**
 * The answer to a sign-in request from a caller past `limit`, or undefined for one within it. A
 * request without an address didn't come from the internet, where Cloudflare sets the header over
 * any the caller sent.
 */
export const pastSignInLimit = async (
  request: Request,
  limit: RateLimit,
): Promise<Response | undefined> => {
  const address = request.headers.get('cf-connecting-ip')
  if (address === null || (await limit.limit({ key: callerAt(address) })).success) return undefined
  return Response.json(
    { error: 'too_many_requests', error_description: 'Too many sign-ins. Try again in a minute.' },
    {
      status: 429,
      headers: {
        'retry-after': RETRY_AFTER,
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      },
    },
  )
}
