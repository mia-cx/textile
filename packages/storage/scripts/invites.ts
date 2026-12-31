// The owner's invite links, and removing people (ops/production.md, Inviting people). Reads where
// storage is from STORAGE_URL, STORAGE_SECRET, and, where Access guards it, STORAGE_ACCESS_CLIENT_ID
// and STORAGE_ACCESS_CLIENT_SECRET, and the site's origin from SITE_URL.
import { connectStorage } from '../src/index.ts'

const USAGE = `Usage:
  invites                                       every link of the owner's, and everyone who joined by invite
  invites make <name> <people> [<YYYY-MM-DD>]   a new link for that many people, until the end of that day (UTC)
  invites stop <name>                           turn a link off
  invites remove <Discord user ID>...           take people's access away, for good`

const {
  STORAGE_URL: url = '',
  STORAGE_SECRET: secret = '',
  STORAGE_ACCESS_CLIENT_ID: clientId = '',
  STORAGE_ACCESS_CLIENT_SECRET: clientSecret = '',
  SITE_URL: site = '',
} = process.env

const say = (line: string) => process.stdout.write(`${line}\n`)
const dayOf = (date: Date) => date.toISOString().slice(0, 10)

/** The last moment of `day`, or undefined when there is no such day. */
const endOf = (day: string) => {
  const end = new Date(`${day}T23:59:59.999Z`)
  return !Number.isNaN(end.getTime()) && dayOf(end) === day ? end : undefined
}

const storage = await connectStorage({
  url,
  secret,
  ...(clientId !== '' && { access: { clientId, clientSecret } }),
})

const list = async () => {
  for (const { name, code, state, joined, limit, endsAt } of await storage.inviteLinks()) {
    const until = endsAt === null ? '' : `  until ${dayOf(endsAt)}`
    say(`${name}  ${state}  ${joined} of ${limit} joined${until}  ${site}/invite/${code}`)
  }
  for (const person of await storage.invitedPeople()) {
    const { userId, link, invitedBy, joinedAt, removedAt } = person
    const by = link ?? (invitedBy === null ? 'never invited' : `invited by ${invitedBy}`)
    const joined = joinedAt === null ? '' : `  joined ${joinedAt.toISOString()}`
    const removed = removedAt === null ? '' : `  removed ${removedAt.toISOString()}`
    say(`${userId}  ${by}${joined}${removed}`)
  }
}

const make = async (name: string, people: string, day?: string) => {
  const endsAt = day === undefined ? null : endOf(day)
  if (!/^[1-9]\d{0,5}$/.test(people) || endsAt === undefined) throw new Error(USAGE)
  const code = await storage.makeInviteLink({ name, limit: Number(people), endsAt })
  if (code === undefined) throw new Error(`There already was a link named "${name}". Pick another.`)
  say(`${site}/invite/${code}`)
}

const stop = async (name: string) => {
  if (!(await storage.stopInviteLink(name))) throw new Error(`There is no link named "${name}".`)
  say(`"${name}" no longer lets anyone in.`)
}

const remove = async (userIds: ReadonlyArray<string>) => {
  if (!userIds.every((id) => /^\d{17,21}$/.test(id))) throw new Error(USAGE)
  for (const userId of userIds) {
    await storage.removePerson(userId)
    say(
      (await storage.isAllowedUser(userId))
        ? `${userId} still has access: take them off DISCORD_OAUTH_ALLOWED_USER_IDS too.`
        : `${userId} no longer has access.`,
    )
  }
}

const [command, ...args] = process.argv.slice(2)
const [first, second, third] = args
if (command === undefined) await list()
else if (command === 'make' && first && second && args.length <= 3) await make(first, second, third)
else if (command === 'stop' && first && args.length === 1) await stop(first)
else if (command === 'remove' && first) await remove(args)
else throw new Error(USAGE)
await storage.close()
