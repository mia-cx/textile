---
title: Local development
description: How textile dev runs a workflow on its author's computer with live events, what stays on Textile, and what differs from a published workflow.
---

`textile dev` runs a project's workflows on the developer's computer against the live events of their
dev bot, and loads them again on save. A published workflow is the reference: the local one gets the
same events, grants, and limits, through the same code.

## Deployed first, then run elsewhere

`textile dev` starts with an ordinary deploy to the dev bot. That gives Textile a sealed revision,
which says which events and intents the bot needs, and what the code may do. From then on only one
thing differs: where a run goes.

1. A bot host posts an event to the dispatch Worker, as always. Schedules and routes arrive there too.
2. The dispatch Worker reads the enabled revision and opens its seal, as always.
3. If the workflow is marked as developed, it hands the run to the bot's `Bot` object, which sends the
   event over a WebSocket to the developer's computer.
4. There the code runs in workerd, with the runtime modules a user Worker carries. Each request it
   makes goes back over the socket, and `Bot.serve` answers it. That is the method that answers user
   Workers, so grants, the deadline, rate limits, and redaction are the same.
5. The computer reports how the run ended, and the dispatch Worker records it, marked as local. The
   code that ran can differ from the revision the record names, so the logs and the Runs page say
   "local code" beside it.

Saving a file builds and loads the code on the computer alone. It takes a new deploy only when Textile
has to know about the change: other events, intents, schedules, or settings, a new route, or anything
in `textile.toml`.

When the computer isn't connected, the deployed revision runs as its user Worker. So a closed laptop
leaves a bot that works, with the code as it was last deployed. A sleeping one can leave its socket
open, so a computer confirms each run as it gets it. After 1.5 seconds without that, the `Bot` object
closes the socket and the user Worker takes that same run. A computer that wakes later finds the run
over, and none of its code's requests are served.

### Alternatives

- **Publish on every save** would need nothing new, but takes seconds, fills the 30 kept revisions in
  an afternoon, and gives no local debugger.
- **A second tunnel** that bot hosts send events to directly would skip the dispatch Worker, and with
  it the seal, the run's record, and schedules and routes.
- **Discord's Gateway from the computer** needs the bot's token there.

## The socket

It's the one connected agents use: `/agents/dev/<workflow>` on central, held by the `Bot` object.
Central checks the login, the allowlist, and that the person manages the bot, also when they bring the
bot's token. The `Bot` object checks all three again before each run, and ends the socket when one no
longer holds. When Discord doesn't say within a second who manages the bot, that run goes to the
deployed revision, nothing goes to the computer, and the socket stays for the next one.

A workflow has one such socket. A second computer replaces the first, which is told so.

The mark in storage (`workflows.developed`) only saves other workflows a question. The `Bot` object
decides whether a computer is there. A mark left behind costs each run one call to it.

## What reaches the computer

| | |
| --- | --- |
| The bot's token | never |
| Events of the developed workflows | whole, as a user Worker gets them, with an interaction's own token |
| The bot's stored secrets | never: the code reads `.env.<environment>` on the computer, and the `Bot` object refuses a secret read from it |
| The bot's database | never: `db` is a local D1 database in `.textile` |
| Stored values (`kv`), schedules | the workflow's own, on Textile |
| What the code requests | the answer, if its grants allow the request |

A login that may open the socket may also publish and enable workflows with any grants. So it gives an
agent no access it lacked. Opening one is recorded in the bot's changes, as publishing is.

A trusted GitHub repository can't open one: its token counts on `/mcp` only.

## Differences from a published workflow

- Each run gets a fresh isolate. On Cloudflare, runs can share one.
- There is no CPU limit. Textile still gives up on a run at its deadline, and refuses its calls after.
- A request the code makes takes at most 23 MiB, since Cloudflare takes WebSocket messages of up to
  32 MiB and base64 adds a third.
- Discord Activities' files aren't served from the computer. The CLI doesn't deploy them yet either.

## Production bots

`textile dev` takes an environment, `dev` by default, and never the `application_id` at the top of
`textile.toml`. Someone can still name production as an environment. Textile can't tell which bot is
which, and the same person could deploy to it anyway.
