---
title: Deploys from GitHub Actions
description: How a workflow run on GitHub proves which repository it is, what it may then do to a bot, and what a leaked or forked workflow can reach.
---

A bot's repository deploys from GitHub Actions without a Textile secret. A person who manages the bot
trusts the repository on textile.cx, and each run proves what it is with a token GitHub signs, as npm
and PyPI do it.

## What a person trusts

A trusted repository names one bot and:

- the repository, as `owner/name`;
- one branch;
- one workflow file in `.github/workflows/`;
- the **most it may ask for**: operations, families, hosts, agents, secret names, whether it may use the
  bot's database, and whether it may answer the public, through an HTTP route or a Discord Activity.

Secrets, the database, and the public are in the list because grants don't cover them. Code that may
read a secret can pass it on wherever it may write or answer.

A bot trusts at most ten repositories.

### Who may change it

Only someone signed in on textile.cx whose Discord role manages the bot. An agent can't, and nor can
the CLI, whose login is an agent's. Otherwise an agent could trust a repository of its own, and keep
its access after its person revoked it.

The person who adds a repository answers for it. Each request checks again that Textile still lets
them in and that Discord still names them as managing the bot. When either ends, the trust does too,
so access follows the application's team as it does for agents. Someone else on the team can add the
repository again.

## The token

`textile deploy` asks GitHub for a token for every request it sends, and sends it as the bearer token
on `/mcp`. Textile gives nothing back that could be kept: there is no exchange for a Textile token, so
no new credential exists that Discord's rotation doesn't guard.

Central recognises a GitHub token by its `iss`, and checks in this order:

| Check | Refuses |
| --- | --- |
| Signature: RS256 only, by a key in GitHub's published set | tokens GitHub didn't sign |
| `iss` is exactly `https://token.actions.githubusercontent.com` | other issuers, including an enterprise's own |
| `aud` is exactly `https://<this Textile>/bots/<application ID>` | tokens made for another service, for staging, or for another bot |
| `exp` and `nbf`, with 30 seconds of clock skew | expired tokens |
| `event_name` is `push` or `workflow_dispatch` | see "Events" |
| `repository`, `ref` (`refs/heads/<branch>`), and `workflow_ref` match a trusted repository | other repositories, forks, branches, tags, and workflow files |
| `repository_id` and `repository_owner_id` match the pinned ones | a new repository or account under an old name |
| The person who added it still has access | see "Who may change it" |
| `jti` wasn't seen before | a token used twice |

The token's `sub` isn't used. Its format changed in 2026 and a repository can customise it, while the
claims above say the same things one by one.

### Events

The branch alone isn't enough. `pull_request_target`, `workflow_run`, and `issue_comment` run with the
default branch as their `ref`, but strangers trigger them, and workflows often check out or read what
the stranger sent. So only `push` and `workflow_dispatch` count, which both need write access to the
repository. A plain `pull_request` never matches, because its `ref` is `refs/pull/<n>/merge`.

### Repository IDs

A name can change hands: an account is renamed or deleted, and someone else takes the name. The
numeric IDs can't. The person types the name, and the first valid token pins the IDs. From then on both
must match, so after a rename or transfer the repository has to be trusted again. Changing what a
trusted repository may ask for keeps its pinned IDs. Removing it forgets them.

Asking GitHub for the IDs up front fails for private repositories, which answer 404 to anyone else.
What is left is the time before the first deploy, so trust that hasn't been used lapses after seven
days.

### Replay

Each token works once. Its `jti` is stored until it expires, in the same step that checks it's new and
hasn't expired by then. That step comes last, so only a trusted repository's tokens are ever stored. A deploy makes a handful
of requests, and GitHub answers a request for a token in well under a second.

### GitHub's keys

Central keeps the key set in memory for an hour. A token signed with an unknown key fetches the set
again, at most once a minute, so made-up key IDs can't turn into requests to GitHub. When GitHub can't
be reached, the answer is 503, never a pass, and the next read waits five seconds.

### What a refused token costs

Any GitHub repository can get a token GitHub signs. A plain column holds each trusted repository's
name, and only the entries with the token's name are opened. The seal still decides. After 20 refused
tokens in a minute, a repository's next ones are refused for a minute before anything is read, counted
by its numeric ID.

## What a run may do

Three tools: `discord_workflow_list`, `discord_workflow_publish`, and `discord_workflow_enable`. Every
other tool is absent, scripts and direct Discord calls included. The listing leaves out the bot's
changes and scheduled calls, which name people and aren't needed to deploy. A run can enable only a
revision that the same repository published.

A workflow keeps its stored values, schedules, and route from one revision to the next. So a repository
enables a workflow by itself only while it is the repository's own: the revision that runs now is its,
or none runs and nobody else has published to the workflow or disabled it. The workflow's row remembers
that, since old revisions go. The statement that enables a revision checks it again.

A publish that asks for more than the most, or to a workflow that isn't the repository's own, is still
stored, because storing runs nothing. Enabling it is refused. It waits on the workflow's page on the
dashboard, where a person sees what sets it off and what it may do, and enables it. After that, the
workflow is the repository's own. The deploy fails with a link there, so the run turns red until
someone looks.

Declaring commands takes no grant, since the code says it outright. Registering them still changes what
everyone who uses the bot sees, so a revision that declares any is within the limit only when the
limit's operations list `create_application_command`, the operation that registers one. A deploy may
also finish removing the commands a deleted or disabled workflow left in Discord, since someone who
manages the bot already decided that they go.

The limit is compared name by name. An operation counts only if the limit lists it, even when a family
in the limit covers it. That refuses a little more than it must, and leaves nothing to interpret.

Removing a repository, or its person losing access, stops new deploys. A revision that runs keeps
running with the terms it was sealed with, until someone disables or replaces it.

## What is recorded

A revision and each entry in the bot's changes keep `owner/name@commit`, from the token's `repository`
and `sha`. The entry's person is the one who trusted the repository, and its source is `github`.
Trusting and removing a repository are entries too.

## Tampering in storage

Revisions are sealed so that whoever writes to storage can't change what a bot runs
([Sealed revisions](revision-seals.md)). A made-up trusted repository would get around that: it could
publish through the front door. So trust is sealed the same way. The bot's `Bot` object seals the
repository, branch, workflow, limit, and person, under the key for workflow secrets, with the bot and
the entry's ID as authenticated data. Central uses only what the seal holds. When the vault key changes,
bot hosts seal trusted repositories again as they start, as they do tokens, secrets, and revisions.

The repository's name, the pinned IDs, and the dates stay in plain columns. Changing them gains nothing, because the token must
match the sealed name as well.

Two things remain possible for someone who writes to storage. They can put back a trusted repository
that was removed, seal included. They can also delete a used `jti`, which matters only to someone who
holds that token in the minutes before it expires.

## What an attacker reaches

| They have | They can | They can't |
| --- | --- | --- |
| A fork, or any other repository | nothing: the token names their repository | |
| A pull request from a fork | nothing: GitHub gives it no token, and its `ref` wouldn't match | |
| Push access to another branch | nothing: `ref` doesn't match | |
| Push access to the trusted branch | publish and run any code within the limit, as the repository's own people can | ask for more than the limit, read a secret outside it, use another bot, or change what is trusted |
| Code in the trusted job, such as a bad dependency of a build step | the same, for as long as the job runs, since the job can ask for tokens | keep access after the job ends |
| One leaked token | one request, on one bot, within minutes, if the deploy didn't use the token first | use it again |
| Read access to the run's log | nothing: `textile` never prints a token | |

So the trusted branch is worth as much as the limit allows. The docs advise protecting the branch,
giving `id-token: write` to the deploying job only, and building in a job without it.

A run can also push old revisions out, since a workflow keeps 30. The one that is running always stays.

## Left for later

- **GitHub environments** (`environment` in the token), with their required reviewers. A person's
  approval of bigger grants covers the part that concerns Textile.
- **Tags.** A deploy on release can run from the branch with `workflow_dispatch`.
- **Other CI**, which needs the scoped deploy token in `DIRECTION.md`.
