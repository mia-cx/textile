# Questions for the owner

## Needed before deploys from GitHub and `textile dev` go to production (#74)

### 12. Should GitHub deploys stay keyless, and is this wording right for the privacy policy?

A deploy from GitHub Actions runs the CLI. Instead of an API key, GitHub signs a token saying which
repository, branch, and workflow file is running, and Textile compares that with what the bot's
manager trusted. So it has to store what was trusted.

- **Keyless (recommended, and built).** There is no key to copy, leak, or replace. The numeric IDs stop
  someone who registers a deleted account's name from deploying to the bot.
- **An API key** in the repository's secrets. Textile would store only the key's hash and who made it,
  and whoever gets the key can deploy until it's revoked.

The wording for keyless, both parts under "Bots we host", the second after the sentence about passing
events to workflows:

> If you let a GitHub repository deploy a bot, we store its name, branch and workflow file, what it
> may use, GitHub's numeric IDs for the repository and its owner, and who added it. We record the
> repository and commit with each version it deploys.

> While someone who manages the bot runs a workflow on their own computer, we send that workflow's
> events there instead.
