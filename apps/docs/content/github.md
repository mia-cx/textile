---
title: Deploy from GitHub
description: Let a GitHub repository deploy its Discord bot from Actions, with no Textile secret in GitHub.
order: 3.6
---

A push to your bot's repository can deploy it. GitHub proves to Textile which repository and branch
the job runs for, so there is no Textile secret to store in GitHub.

First [deploy once from a terminal](cli.md), so your repository has a `textile.toml` and its secrets
are set.

## 1. Let the repository deploy

On the dashboard, open your bot's **Deploys** tab and add the repository:

- **Repository, branch, and workflow file.** Only this file, on this branch, can deploy.
- **The most its workflows may use.** It starts with what your bot's running workflows have now.
  Workflows that [declare commands](workflows.md#slash-commands-and-context-menus) need the operation
  `create_application_command` here, though not in their grants.

You have to manage the bot to do this, and an agent can't do it for you. The first deploy has to come
within seven days.

## 2. Add the workflow

Save this as `.github/workflows/deploy.yml` in your repository, on the branch you named:

```yaml
name: Deploy
on:
  push:
    branches: [main]

permissions:
  contents: read
  id-token: write # Lets the job ask GitHub for its token.

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          path: bot
      - uses: actions/checkout@v7
        with:
          repository: mia-cx/textile
          ref: main # Better: a commit you looked at.
          path: textile
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npx pnpm install --filter ./apps/cli
        working-directory: textile
      - run: node ../textile/apps/cli/src/bin.ts deploy
        working-directory: bot
        env:
          TEXTILE_URL: https://YOUR_RELAY_HOST/mcp
```

For an [environment](cli.md#environments), add `--env staging` to the last command. Each
environment's bot trusts the repository on its own **Deploys** tab.

## When a deploy waits for you

A new revision is stored but not run, and the job fails with a link, when:

- **The workflow isn't the repository's.** Someone else published what it runs now, or it isn't running
  and someone else published to it or disabled it. That includes a workflow you deployed from a
  terminal, so its first deploy from GitHub waits.
- **It asks for more than the repository may use.**

Open the link to see the code, what sets it off, and what it may use. Run it there, and the
repository's next deploys of that workflow run by themselves. For one that asks for more, you can also
raise what the repository may use on the **Deploys** tab and deploy again. The other workflows are
deployed as usual.

## Keep it safe

Whoever can push to the branch can run code as your bot, within what you allowed.

- Protect the branch, and require a review for changes to it.
- Allow only what the bot needs. A workflow that can read a secret can pass it on: to a host, in a
  Discord message, or through an HTTP route or Activity, which anyone can open.
- Build and test in another job, without `id-token: write`.

Deploys run on `push` and `workflow_dispatch` only. Other triggers, such as `pull_request_target`, are
refused, because people without write access can set them off. Forks can't deploy.

## When a repository stops deploying

New deploys are refused once you remove the repository, once the person who added it no longer manages
the bot, and once it's renamed or moved to another account. For the last two, someone who manages the
bot can add it again on the **Deploys** tab. If you delete a repository and make a new one under the
same name, remove the old entry first.

What it already deployed keeps running, with what it was allowed then. To stop that too, disable the
workflow on its page.
