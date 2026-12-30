---
"@textile/auth-server": minor
"@textile/broker": minor
"@textile/dispatch": minor
"@textile/server": minor
"@textile/web": minor
---

You can message your bot and have the agent on your own computer answer in Discord, with any harness that speaks the Agent Client Protocol. `scripts/agent.mjs` starts the harness and connects it to the bot at `/agents/<name>`, a workflow hands it messages with `agents.connect(client, name)` from `textile`, and its permission questions come with buttons, or `--full-access` lets it act without asking. The agent takes messages only from the person who signed in, unless they allow others, and Textile stores none of them.
