# @textile/dispatch

## 0.1.0

### Minor Changes

- 567dede: A `defineSettings` list of roles, channels, or users is picked from Discord's own selects instead of typed as mentions or IDs. `/name set` saves the options given, then answers with an ephemeral message holding a multi-select for each such list, filled with what's saved; each choice saves at once and shows the selects again. The same checks apply: Manage Server for every choice, and a role only from a member who could give it out themselves, with a refused choice going back to what's saved. A list holds up to 25 items, and a feature up to 13 such lists. Other lists are still typed. The Building bots guide says so, and that the bot can give only roles below its own highest role.

### Patch Changes

- @textile/isolate@0.1.0
