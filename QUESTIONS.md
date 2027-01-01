# Questions for the owner

Each question stands on its own. Delete one once it's answered, and the file once it's empty.

## Needed before the next production release

### 1. Is this voice wording right for the terms?

A bot can now replace the first line of the notice Textile posts before it listens in a voice
channel (#249). The terms should say that the text has to be true. Goes under "Use it responsibly":

> If your bot receives voice, Textile posts a notice in the channel first. You can replace its
> description of how the audio is used. Your description must be truthful and verifiable: say what
> your bot really does with the audio, including whether it is recorded and how long it is kept, in a
> way that people in the channel and Textile can check. Your bot must not post anything that imitates
> Textile's notice or its buttons.

### 2. Is this opt-out wording right for the privacy policy?

Textile now also stores the ID of the click with which someone opts out of being heard, so an older
"undo" that Discord sends again can't cancel it (#280). Replaces the sentence about opting out:

> If someone opts out of being heard, we store their Discord user ID, the ID of their click, which
> shows when they clicked, and the bot and server they opted out in, so that we can respect it.

## Needed before registered bots go to production (#128)

A person gives Textile a bot's token once, then picks which bots each agent may use.

### 3. Who may add a bot on the dashboard?

- **Only the bot's owner and team members on Discord (recommended).** `DIRECTION.md` says this, and
  the new sign-in page does it.
- **Anyone who holds the token**, as the dashboard does today.

### 4. Is the new sentence on the sign-in page right?

"Connecting lets **Claude Code**, at `http://127.0.0.1`, use Textile for you as the bots you choose."
It used to end "with the bot token it supplies", which is no longer true.

### 5. Is this wording right for the privacy policy and the terms?

Privacy, "Bots we host", in place of the sentence about `X-Discord-Bot-Token`:

> When you connect an agent, you choose which of your bots it may act as. We store that choice with
> the agent's name and when you connected it. Your agent does not need the bot's token. Some clients
> still send it with each request, and we use it for that request as described here. Each time an
> agent acts without the token, we ask Discord who manages the bot, and we store that list of Discord
> user IDs and roles.

Privacy, cookies:

> Encrypted login state expires ten minutes after we last showed you the page.

Terms, "Who may use it":

> When you let an agent act as a bot, you are responsible for what it does as that bot until you
> revoke it.

## Needed before settings panels go to production (#221)

Someone who runs a Discord server can change a bot's settings at textile.cx/servers.

### 6. When should Discord ask for a person's server list?

Textile needs the list to show the servers they can configure.

- **Only when they open Servers (recommended).** Nobody on the waitlist is asked for it. People see
  one more Discord screen the first time they open Servers after each sign-in.
- **At every sign-in**, as it is built now. One screen fewer, and everyone is asked.

### 7. Is this wording right for the privacy policy?

It says "We do not request your server list or messages" today. In its place, with "sign in on
textile.cx" becoming "open the Servers page" if only that page asks:

> We do not request your messages. When you sign in on textile.cx, we also ask Discord for the list
> of servers you're in (the guilds scope), to show you the ones where you can configure a bot. We read
> that list when you open the Servers page and don't store it. When you change a bot's settings in a
> server, we record your Discord user ID, the feature, the server's ID, and when, and the bot's
> managers can see that.

## Needed before deploys from GitHub and `textile dev` go to production (#74)

### 12. Is this wording right for the privacy policy?

A bot can trust a GitHub repository to deploy it, and a developer can run a bot's code on their own
computer. Both go under "Bots we host". The second one follows the sentence about passing events to
workflows:

> If you let a GitHub repository deploy a bot, we store its name, branch and workflow file, what it
> may use, GitHub's numeric IDs for the repository and its owner, and who added it. We record the
> repository and commit with each version it deploys.

> While someone who manages the bot runs a workflow on their own computer, we send that workflow's
> events there instead.

## Needed before invite links go to production (#356)

Someone opens an invite link, signs in with Discord, and is in at once.

### 13. Should people who join by invite get invites of their own?

- **Not yet (recommended).** Only you and the people you add by hand have a link. Invited people get
  theirs once there are limits per person and a way to handle abuse.
- **Yes, 5 each**, as it is built now. Access then spreads without you: in a test, one person's link had
  let in 155 people after three rounds.

### 14. Is this wording right for the privacy policy?

It keeps a removed person's Discord ID even when they ask for deletion, because without it another
invite would let them back in. Under "Your account":

> - Your invite links: each one's address, when you made it, and when you replaced it.
> - If you joined by invite: the link you used, which tells us who invited you, and when you joined.
> - If we took your access away: when.

After that list:

> Only we can see who invited whom. The person who invited you sees how many of their invites are left,
> not who used them. We keep this until you ask us to delete it. If we took your access away, we keep
> your user ID and that date, so that an invite doesn't let you back in.

## Whenever it suits

### 8. Is `@mia-cx/textile` the right name for the command on npm?

`textile` and the `@textile` scope are taken. The name is easy to change until the first publish,
which has to be done by hand (#74).

### 9. Should a bot list its slash commands in its code?

As it lists its schedules: `new Client({ intents: [], commands: [shop, leaderboard] })`. Enabling the
bot would then register them with Discord. Today a separate script has to do that. Recommended, since
agents and people both forget the script.

### 10. Can `spike/` go?

It's an experiment from the start of the project that nothing uses, and it causes 33 of the repo's 38
security alerts, among them the only critical one. Git keeps it.

### 11. Should GitHub require a pull request with green checks for every change to `main`?

It doesn't today. Recommended: yes. Every change already goes that way, so nothing changes in how you
or your agents work. The steps are in #333, which also lets only `main` use the Cloudflare deploy
token. Two of them need you: making the new token in Cloudflare, and the organisation's secrets.
