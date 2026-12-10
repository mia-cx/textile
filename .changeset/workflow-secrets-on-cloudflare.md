---
"@textile/server": minor
---

Workflow secrets get their own key derived from `TOKEN_VAULT_KEY`, as bot tokens did, so the broker on Cloudflare answers `secrets.get()` for routes the dispatch Worker runs. With `TOKEN_VAULT_DERIVED_KEYS=true`, bot hosts seal secrets under it, and each host seals every stored token and secret still under the vault key itself again, in the background, when it starts.
