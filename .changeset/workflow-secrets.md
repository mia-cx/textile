---
"@textile/server": minor
"@textile/web": patch
---

Workflows read credentials from secrets instead of their source. `discord_secret_set`, `discord_secret_delete` and `discord_secret_list` manage a bot's secrets, which bot hosts encrypt like bot tokens and no tool returns. A workflow declares the secrets it reads in `discord_workflow_publish`'s `secrets`, reads them with `import { secrets } from 'textile'`, and can't be enabled while one is unset. A secret's value reads `[redacted]` in run logs and errors. The docs' webhook example reads its shared secret this way.
