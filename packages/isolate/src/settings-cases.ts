/**
 * One server, one feature, and what happens as each of its members changes a setting: the cases
 * the slash command and the site's panels both have to answer alike (settings.ts).
 */
import { featureOf, type ServerRole } from './settings.ts'

const MANAGE_GUILD = 1n << 5n
const MANAGE_ROLES = 1n << 28n

/** Its roles, lowest first. A role's name is its key here. */
const ROLES = {
  everyone: '223456789012345678',
  newcomer: '523456789012345678',
  integration: '523456789012345679',
  helper: '523456789012345682',
  moderator: '523456789012345680',
  admin: '523456789012345681',
} as const
export type CaseRole = keyof typeof ROLES

const role = (name: CaseRole, position: number, permissions = 0n) => ({
  id: ROLES[name],
  name,
  position,
  managed: name === 'integration',
  permissions: String(permissions),
})

export const SETTINGS_SERVER = {
  id: ROLES.everyone,
  roleIds: ROLES,
  roles: [
    role('everyone', 0),
    role('newcomer', 1),
    role('integration', 2),
    role('helper', 4, MANAGE_GUILD),
    role('moderator', 5, MANAGE_GUILD | MANAGE_ROLES),
    role('admin', 10, 1n << 3n),
  ] satisfies ReadonlyArray<ServerRole & { readonly name: string }>,
  channelIds: ['123456789012345678', '123456789012345679'],
  /** Who changes settings: the owner, who holds no role, and members with one role each. */
  members: {
    owner: { id: '456789012345678903', roles: [] },
    moderator: { id: '456789012345678901', roles: [ROLES.moderator] },
    helper: { id: '456789012345678904', roles: [ROLES.helper] },
  },
} as const
export type CaseMember = keyof typeof SETTINGS_SERVER.members

export const SETTINGS_FEATURE = {
  name: 'autorole',
  description: 'Give new members a role',
  settings: {
    role: { type: 'role', description: 'The role new members get' },
    bots: { type: 'boolean', default: false, description: 'Give bots the role too' },
    delay: { type: 'integer', default: 5, description: 'Minutes to wait' },
    greeting: { type: 'string', maxLength: 10, description: 'What to tell new members' },
    skip: { type: 'string', list: true, description: 'Names to skip' },
    levels: { type: 'integer', list: true, description: 'Levels that count' },
    extra: { type: 'role', list: true, description: 'More roles new members get' },
    quiet: { type: 'channel', list: true, description: 'Channels to stay quiet in' },
  },
} as const

/** `SETTINGS_FEATURE` as publishing stores it with a revision. */
export const PUBLISHED_FEATURE = featureOf(SETTINGS_FEATURE)

export interface SettingsCase {
  readonly why: string
  readonly by: CaseMember
  readonly setting: keyof typeof SETTINGS_FEATURE.settings
  /** What they type or pick. */
  readonly asked: string | number | boolean | ReadonlyArray<string>
  /** What is saved, or why nothing is, given how the answer names a role. */
  readonly saved?: string | number | boolean | ReadonlyArray<string | number>
  readonly refused?: (named: (role: CaseRole) => string) => string
}

const [CHANNEL, OTHER_CHANNEL] = SETTINGS_SERVER.channelIds
const NEEDS_MANAGE_ROLES = () => 'You need Manage Roles to choose roles.'
const tooHigh = (name: CaseRole) => (named: (role: CaseRole) => string) =>
  `${named(name)} isn't below your highest role, so you can't give it out.`

export const SETTINGS_CASES: ReadonlyArray<SettingsCase> = [
  { why: 'a true or false', by: 'helper', setting: 'bots', asked: true, saved: true },
  { why: 'a number', by: 'helper', setting: 'delay', asked: 30, saved: 30 },
  { why: 'text', by: 'helper', setting: 'greeting', asked: 'Hi, you!', saved: 'Hi, you!' },
  {
    why: 'text past its length',
    by: 'helper',
    setting: 'greeting',
    asked: 'Hello there',
    refused: () => 'greeting takes at most 10 characters.',
  },
  {
    why: 'a list of text, once each',
    by: 'helper',
    setting: 'skip',
    asked: 'ann, bob,ann',
    saved: ['ann', 'bob'],
  },
  {
    why: 'a list of numbers',
    by: 'helper',
    setting: 'levels',
    asked: '5 10, 20',
    saved: [5, 10, 20],
  },
  {
    why: 'a list with an item that is no number',
    by: 'helper',
    setting: 'levels',
    asked: '5 ten',
    refused: () => "Couldn't read `ten` as an integer for levels.",
  },
  {
    why: 'picked items for a setting that is typed now',
    by: 'helper',
    setting: 'skip',
    asked: [CHANNEL],
    refused: () => 'That setting no longer exists.',
  },
  {
    why: 'channels, once each',
    by: 'helper',
    setting: 'quiet',
    asked: [CHANNEL, OTHER_CHANNEL, CHANNEL],
    saved: [CHANNEL, OTHER_CHANNEL],
  },
  {
    why: 'a role below their highest',
    by: 'moderator',
    setting: 'role',
    asked: ROLES.newcomer,
    saved: ROLES.newcomer,
  },
  {
    why: 'their own highest role',
    by: 'moderator',
    setting: 'role',
    asked: ROLES.moderator,
    refused: tooHigh('moderator'),
  },
  {
    why: 'a role above theirs, among others',
    by: 'moderator',
    setting: 'extra',
    asked: [ROLES.newcomer, ROLES.admin],
    refused: tooHigh('admin'),
  },
  {
    why: 'a role without Manage Roles',
    by: 'helper',
    setting: 'role',
    asked: ROLES.newcomer,
    refused: NEEDS_MANAGE_ROLES,
  },
  {
    why: 'any role, as the owner',
    by: 'owner',
    setting: 'role',
    asked: ROLES.admin,
    saved: ROLES.admin,
  },
  {
    why: 'an integration’s role, even as the owner',
    by: 'owner',
    setting: 'role',
    asked: ROLES.integration,
    refused: (named) =>
      `${named('integration')} belongs to an integration, so no one can give it out.`,
  },
  {
    why: '@everyone, even as the owner',
    by: 'owner',
    setting: 'role',
    asked: ROLES.everyone,
    refused: (named) => `${named('everyone')} can't be given out.`,
  },
]
