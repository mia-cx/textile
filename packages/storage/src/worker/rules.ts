/** Rules that more than one file's queries go by. */

/**
 * How long an unused client grant lasts: a day past the 30 its refresh token does
 * (`REFRESH_SECONDS` in packages/login), after which nothing it issued works anymore.
 */
export const GRANT_IDLE_MS = 31 * 24 * 60 * 60 * 1000

/** A bot has enabled workflows. */
export const WORKING = `EXISTS (
  SELECT 1 FROM workflows w WHERE w.bot_id = bots.id AND w.enabled_revision IS NOT NULL
)`
/** A bot's enabled workflows keep it online, or a person does. */
export const HELD = `(bots.kept_online OR ${WORKING})`
