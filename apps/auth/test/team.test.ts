import { managersOf } from '@textile/discord-api/managers'
import type { TeamMember } from '@textile/storage'
import { describe, expect, it } from 'vitest'
import { TEAM_FRESH_MS, teamRefresher } from '../src/team.ts'

const OWNER = '111111111111111111'
const ADMIN = '222222222222222222'
const DEVELOPER = '333333333333333333'
const READER = '444444444444444444'
const INVITED = '555555555555555555'

const member = (id: string, role: string, membership_state = 2) => ({
  membership_state,
  role,
  user: { id },
})

describe('who Discord names as managing a bot', () => {
  it('is the owner of an application no team owns', () => {
    expect(managersOf({ id: 'app', owner: { id: OWNER } })).toEqual([
      { userId: OWNER, role: 'manage' },
    ])
  })

  it("is a team's owner and accepted members, Read-only ones only to look", () => {
    const application = {
      // A team-owned application's owner is the team, not a person.
      owner: { id: 'team-user' },
      team: {
        owner_user_id: OWNER,
        members: [
          member(ADMIN, 'admin'),
          member(DEVELOPER, 'developer'),
          member(READER, 'read_only'),
          member(INVITED, 'admin', 1),
        ],
      },
    }
    expect(managersOf(application)).toEqual(
      expect.arrayContaining([
        { userId: OWNER, role: 'manage' },
        { userId: ADMIN, role: 'manage' },
        { userId: DEVELOPER, role: 'manage' },
        { userId: READER, role: 'view' },
      ]),
    )
    expect(managersOf(application)).toHaveLength(4)
  })

  it('is nobody when Discord answers something else', () => {
    expect(managersOf(undefined)).toEqual([])
    expect(managersOf({ team: { members: 'nope' } })).toEqual([])
  })
})

describe('reading a team again', () => {
  const fakeStorage = () => {
    const state: { checkedAt?: number; triedAt?: number; members?: ReadonlyArray<TeamMember> } = {}
    return {
      state,
      storage: async () => ({
        tryBotTeam: async (_botId: string, at: number) => {
          state.triedAt = at
        },
        botTeamCheckedAt: async () => state.checkedAt,
        setBotTeam: async (_botId: string, members: ReadonlyArray<TeamMember>, at: number) => {
          state.members = members
          state.checkedAt = at
        },
      }),
    }
  }

  it('reads it when never read, again once stale, and not in between', async () => {
    const { state, storage } = fakeStorage()
    let now = 1_000_000
    let reads = 0
    const refresh = teamRefresher(
      storage,
      async () => {
        reads++
        return { owner: { id: OWNER } }
      },
      () => now,
    )
    await refresh('bot')
    expect(state.members).toEqual([{ userId: OWNER, role: 'manage' }])
    now += TEAM_FRESH_MS - 1
    await refresh('bot')
    expect(reads).toBe(1)
    now += 1
    await refresh('bot')
    expect(reads).toBe(2)
  })

  it('keeps the team as it was when Discord can’t be asked, and records the attempt first', async () => {
    const { state, storage } = fakeStorage()
    const refresh = teamRefresher(
      storage,
      async () => {
        expect(state).toEqual({ triedAt: 1_000 })
        throw new Error('no stored token')
      },
      () => 1_000,
    )
    await refresh('bot')
    expect(state).toEqual({ triedAt: 1_000 })
  })
})
