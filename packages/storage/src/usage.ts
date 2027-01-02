/** What storage counts itself, each a total over everyone. */
export type StoredUsageMetric =
  /** People central's allowlist names or who joined by invite, each once. */
  | 'peopleWithAccess'
  /**
   * People with access whose agents or CLI were used: that day, and in the 7 and 30 days ending with
   * it. Visits to the dashboard leave no trace, so they don't count.
   */
  | 'activeDay'
  | 'active7Days'
  | 'active30Days'
  /** Agents and CLIs not revoked, whose sign-in hasn't lapsed. */
  | 'agents'
  /** Bots whose token is stored. */
  | 'bots'
  /** Those a person or an enabled workflow keeps online, unless Discord refused them. */
  | 'botsKeptOnline'
  | 'botsWithWorkflows'
  | 'enabledWorkflows'
  /** Every run ever recorded, also those deleted since. */
  | 'runs'
  /** Revisions published that day. */
  | 'publishes'

/**
 * `waitlistEntries` is central's to count: a row for everyone who signed in, with access or not,
 * until it's deleted.
 */
export type UsageMetric = StoredUsageMetric | 'waitlistEntries'

export type UsageTotals = Readonly<Partial<Record<UsageMetric, number>>>

/** A recorded day's totals, `day` a UTC date such as `2027-01-02`. */
export interface UsageDay {
  readonly day: string
  readonly totals: UsageTotals
}
