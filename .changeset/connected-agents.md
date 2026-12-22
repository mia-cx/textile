---
"@textile/auth-server": minor
"@textile/dispatch": minor
"@textile/web": minor
"@textile/server": minor
---

The dashboard lists the agents you connected, at `/dashboard/agents`: each by the name its client gave itself, with the bots it used, when you connected it, and when it was last used. Revoke, once confirmed, refuses the agent's next MCP request, voice socket, and refresh, so it has to sign in again, and closes a voice socket it has open within about a minute. Connecting an agent records a client grant in storage, which its relay tokens carry and central checks on every request; while storage can't be read, central answers 503 rather than let anyone in or sign anyone out. Every agent connected before this signs in once more, as does everyone signed in to the site. A workflow revision records the agent that published it, and its page names the agent beside the publisher. An agent unused for 31 days is forgotten, since its sign-in has lapsed. An auth server without storage, and a self-hosted relay, sign agents in as before.
