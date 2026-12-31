/** How many people each person can invite, through every link of their own together. */
export const INVITES_PER_PERSON = 5

/**
 * Whether an invite link lets someone new in: `stopped` once it was replaced or turned off, or its
 * maker lost access, `ended` past its end date, and `unknown` when there never was one.
 */
export type InviteState = 'open' | 'used-up' | 'ended' | 'stopped' | 'unknown'

/** A person's own invite link, and how many of their invites are left. */
export interface OwnInvite {
  readonly code: string
  readonly left: number
  readonly limit: number
}

/** A link the owner makes. */
export interface NewInviteLink {
  readonly name: string
  /** How many people may join through it. */
  readonly limit: number
  /** Null for one without an end date. */
  readonly endsAt: Date | null
}

/** A link the owner made, and how many people joined through it. */
export interface InviteLink extends NewInviteLink {
  readonly code: string
  readonly state: InviteState
  readonly joined: number
}

/** Someone who joined by invite, or was removed. */
export interface InvitedPerson {
  readonly userId: string
  /** The owner's link they used, by name, or null. */
  readonly link: string | null
  /** Whose own link they used, by Discord user ID, or null. */
  readonly invitedBy: string | null
  /** Null for someone removed who never joined by invite. */
  readonly joinedAt: Date | null
  readonly removedAt: Date | null
}
