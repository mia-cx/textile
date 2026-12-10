---
"@textile/server": minor
---

Bot hosts seal bot tokens and Gateway sessions under separate keys derived from `TOKEN_VAULT_KEY`, and seal each token stored under the vault key itself again as they read it. The broker on Cloudflare gets only the token key, so it can call Discord as a bot but never resume its sessions. Nothing to configure: the vault key stays the same.
