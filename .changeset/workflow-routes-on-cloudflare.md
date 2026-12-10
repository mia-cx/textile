---
"@textile/server": minor
---

Bot hosts open bot tokens and Gateway sessions sealed either under `TOKEN_VAULT_KEY` itself or under separate keys derived from it. With `TOKEN_VAULT_DERIVED_KEYS=true` they seal under the derived keys, and seal each token stored under the vault key again, in the background, as they read it. The broker on Cloudflare gets only the token key, so it can call Discord as a bot but never resume its sessions. Turn the setting on only once every bot host runs this version, since older ones can't open the new envelopes.
