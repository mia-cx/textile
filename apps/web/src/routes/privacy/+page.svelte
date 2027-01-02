<script lang="ts">
import LegalDocument from '#lib/components/LegalDocument.svelte'

const email = 'hello@mia.cx'
</script>

<LegalDocument path="/privacy" title="Privacy policy" effective="2027-01-01">
  <p>
    Mia Riezebos, based in the Netherlands, operates Textile and is responsible for the personal data processing
    described here. Contact <a href="mailto:{email}">{email}</a> for privacy questions or requests. This policy covers
    the Textile Discord application, Textile at <a href="https://textile.cx">textile.cx</a> including its sign-in,
    waitlist, dashboard, and bot hosting, the earlier Discord MCP relay at
    <a href="https://discord.mia.cx/mcp">discord.mia.cx/mcp</a>, and these policy pages. Independently hosted copies have
    their own operators and policies.
  </p>

  <h2>Your account</h2>
  <p>
    Your Textile account is your Discord account. We use Discord OAuth with the <code>identify</code> scope. Discord supplies your user ID and basic profile
    information, such as username and avatar. We use your user ID, authorisation status, and grant expiry to
    authenticate requests. We do not request your messages. Signing in on textile.cx also requests the
    <code>email</code> and <code>guilds.join</code> scopes for the waitlist, described below. We never ask for your Discord password or personal account token.
  </p>
  <p>
    When you sign in on textile.cx, we also ask Discord for the list of servers you're in (the <code>guilds</code>
    scope), to show you the ones where you can configure a bot. We read that list when you open the Servers page and
    don't store it. When you change a bot's settings in a server, we record your Discord user ID, the feature, the
    server's ID, and when, and the bot's managers can see that.
  </p>
  <p>
    We store these things about your account, under your Discord user ID:
  </p>
  <ul>
    <li>Whether you have access to Textile.</li>
    <li>The bots you brought to Textile, and when.</li>
    <li>The bots you manage because Discord says you own them or are on their team, and your role there.</li>
    <li>
      The agents you connected: each one's name, when you connected it, when it last used Textile, which bots it used,
      and whether you revoked it.
    </li>
    <li>
      The changes you or your agents made to a bot: what changed, when, and whether an agent or the dashboard made the
      change. We never record the value of a secret or a stored value there.
    </li>
    <li>Your invite links: each one's address, when you made it, and when you replaced it.</li>
    <li>If you joined by invite: the link you used, which tells us who invited you, and when you joined.</li>
    <li>If we took your access away: when.</li>
  </ul>
  <p>
    We use them to show you your bots and agents, to decide who may manage each bot, and to show a bot's managers who
    changed it. Everyone who can open a bot can see your Discord user ID beside the changes you made, and the name of
    the agent that published a workflow. We delete an agent's record 31 days after it last used Textile, or once the
    workflow versions it published are gone if that is later. We keep the rest until you ask us to delete it.
  </p>
  <p>
    Only we can see who invited whom. The person who invited you sees how many of their invites are left, not who used
    them. We keep this until you ask us to delete it. If we took your access away, we keep your user ID and that date,
    so that an invite doesn't let you back in.
  </p>
  <p>
    We do not store Discord's OAuth access token. We wrap it in an encrypted credential held by your MCP client, and
    recheck the Discord grant when authenticating requests. Each credential lasts at most seven days. Your client also receives an encrypted refresh credential that renews access.
    Each renewal replaces it, and an unused one expires after thirty days. Revoking Textile in Discord's Authorised Apps
    stops renewal.
  </p>
  <p>
    Once a day we count how many people, agents, bots, and workflows use Textile, and how often workflows were
    published and ran. We keep only the totals, which don't identify anyone, and use them to see how Textile grows.
  </p>

  <h2>The waitlist</h2>
  <p>
    Signing in on textile.cx puts you on the waitlist for Textile's closed alpha. We add you to the Textile Discord server
    with its Waitlist role, using the <code>guilds.join</code> scope, or give you the role if you are already a member.
    You can leave the server at any time.
  </p>
  <p>
    We store three things about each person on the waitlist: your Discord user ID, the email address Discord shares with
    us, and when you first signed in. We use them for one purpose: to email you when you get access. We keep them until
    we have sent that email, or until you ask us to delete them. Signing in again updates the stored email if Discord
    now shares a different one. We do not use the address for newsletters or marketing, or share it with anyone else.
  </p>

  <h2>Bots we host</h2>
  <p>
    When you or your agent brings a bot to Textile, we store its token, encrypted. We use it to act as the bot when you
    or your agent asks, and to keep the bot online and run its workflows and voice while your agent is offline. We
    must read the token in memory to use it, so this is not end-to-end encryption. The dashboard never shows a token
    again. We keep it until you replace it, or until you ask us to delete the bot.
  </p>
  <p>
    When you connect an agent, you choose which of your bots it may act as. We store that choice with the agent's name
    and when you connected it. Your agent does not need the bot's token. Some clients still send it with each request,
    and we use it for that request as described here. Each time an agent acts without the token, we ask Discord who
    manages the bot, and we store that list of Discord user IDs and roles.
  </p>
  <p>
    For each bot we also store what you or your agent gives it: its workflows' code, files, and schedules, the values
    and database its workflows save, and its secrets, encrypted. We keep a log of each workflow run, including anything
    the workflow printed and any error, for seven days. We keep the rest until you or your agent deletes it, or until
    you ask us to delete the bot. You decide what your workflows save about other people, so you are responsible for
    that data, and we process it for you.
  </p>
  <p>
    While a bot is online, Discord sends us the events it subscribes to, which can include messages and member details.
    We pass them to the bot's workflows and do not store them ourselves. While someone who manages the bot runs a
    workflow on their own computer, we send that workflow's events there instead.
  </p>
  <p>
    If you let a GitHub repository deploy a bot, we store its name, branch and workflow file, what it may use, GitHub's
    numeric IDs for the repository and its owner, and who added it. We record the repository and commit with each
    version it deploys.
  </p>
  <p>
    When an agent uses voice, we relay audio between Discord and your agent and never store it. If someone
    indicates that their voice should not be shared with bots, we store their Discord user ID, the ID of their click,
    which shows when they clicked, and the bot and server they opted out in, so that we can respect it.
  </p>
  <p>
    The earlier relay at discord.mia.cx does not save bot tokens. It validates the token your client sends with Discord
    and uses it for that request only.
  </p>

  <h2>Discord content</h2>
  <p>
    Depending on the requested operation and the bot's permissions, we process Discord IDs, messages, member or server
    details, attachments metadata, and other API request or response data. This can include information about people
    who never sign in to Textile. We receive it from your client or Discord, relay it to its requested destination, and
    do not maintain a message archive or Discord-response cache.
  </p>
  <p>
    OAuth login does not limit a bot to your personal server permissions. Only send requests and share data that you are
    entitled to process. Do not send sensitive personal data unless the operation is lawful and permitted by Discord's
    rules.
  </p>

  <h2>Cookies, local credentials, and retention</h2>
  <p>
    A necessary, secure, HTTP-only login cookie binds the browser to the OAuth flow. It expires after ten minutes or is
    cleared when the flow completes. Encrypted login state expires ten minutes after we last showed you the page.
    One-time authorisation codes expire after one minute. The relay keeps hashes of used codes in server memory to prevent replay. It removes expired
    hashes when another code is exchanged or the process restarts. Dynamic client registrations expire after thirty
    days and live in the client's encrypted registration credential, not a registry database.
  </p>
  <p>
    Signing in on textile.cx also sets a secure, HTTP-only <code>__Host-textile_session</code> cookie that holds your Discord
    user ID, your name, and the site's access credential, sealed so only the site can read it. It lasts seven days, or
    less if that credential expires sooner, and signing out clears it.
  </p>
  <p>
    Your MCP client decides how it stores its credentials. The optional command-line login helper saves the relay
    credential in a local, owner-readable file. It does not save a bot token. Removing that file does not remove
    credentials saved by another client or revoke the Discord grant.
  </p>
  <p>
    Hosting infrastructure can process IP addresses, request times, paths, response status, and error details for
    operation and security. Access logging is disabled for the hosted MCP route. Infrastructure logs created before that
    change can remain until rotation or deletion. Operational records are retained only while needed for
    troubleshooting, security incidents, or legal obligations. Support emails remain only while needed to handle the
    request and any related legal obligations. Ask us about records relating to you; we do not promise a fixed deletion
    period for records we must legally retain.
  </p>

  <h2>Why we process data</h2>
  <p>
    We process your account, your bots, and requested operations to provide the service under our
    <a href="/terms">terms</a>. We keep
    your waitlist details because you asked to join the waitlist, to take that step at your request. We rely
    on legitimate interests to operate an authorised relay, protect it from abuse, troubleshoot failures, and respond to
    support requests. This includes handling other people's data only as needed for authorised Discord operations, with
    their rights taken into account. We also process information when required by law. If we rely on consent for an
    optional purpose, you can withdraw it without affecting earlier lawful processing.
  </p>
  <p>
    We do not sell personal data, use Discord data for advertising, or train AI models on it. Textile does not provide
    an AI model itself. We use no advertising cookies or behavioural analytics in the relay.
  </p>

  <h2>Who receives data</h2>
  <p>
    Discord receives credentials and API requests needed to validate access and carry out your operations. Your chosen
    MCP client receives tool results. If you connect an AI provider, that provider may also receive the results and
    retain them under its own policy. Connecting that client instructs us to return the requested data to it. Do not use
    providers or settings that train models on Discord message content without Discord's express permission.
  </p>
  <p>
    Cloudflare hosts the website, its sign-in, the dashboard, and these policy pages, runs your workflows, and stores
    account, bot, and waitlist data in databases located in eastern North America. Google Cloud runs the servers that
    keep bots online and carry voice, in the eastern United States. The earlier relay at discord.mia.cx runs on our own
    servers. Infrastructure providers process data needed to deliver their services. We may disclose data where
    legally required or necessary to address abuse or security incidents. Access is limited to people and providers who
    need it for these purposes.
  </p>
  <p>
    Discord, Cloudflare, Google, and your chosen client or AI provider may process data outside your country, including outside
    the European Economic Area. Their processing follows their own policies. Where we arrange an international transfer,
    we must use the safeguards required by applicable law. Contact us for information about applicable providers and
    safeguards. See <a href="https://discord.com/privacy">Discord's privacy policy</a>,
    <a href="https://www.cloudflare.com/privacypolicy/">Cloudflare's privacy policy</a>, and the
    <a href="https://cloud.google.com/terms/cloud-privacy-notice">Google Cloud privacy notice</a>.
  </p>

  <h2>Your choices and rights</h2>
  <p>
    Stop an agent's access by revoking it in the dashboard, or every agent's by revoking Textile in Discord's Authorised
    Apps settings. Reset your bot token in Discord to take the bot offline and make the token we store useless. To delete
    your account or a bot, email <a href="mailto:{email}">{email}</a>. Changes to messages or server settings persist in Discord
    until someone with permission changes them. Your client or AI provider controls any copies it retains; contact it
    separately for deletion.
  </p>
  <p>
    You can ask us to access, correct, delete, restrict, or provide a portable copy of your personal data, and object to
    processing, where applicable law provides those rights. This applies even if your data passed through the relay
    without you signing in. Email <a href="mailto:{email}">{email}</a> with enough information to identify the relevant
    request or Discord user. Do not send tokens or identity documents unless we arrange a secure, necessary verification
    step. We respond within applicable legal deadlines and explain any lawful limits. We delete data we hold when it is
    no longer needed or a valid deletion request requires it, unless the law requires retention.
  </p>
  <p>
    You may complain to your local data protection authority. In the Netherlands, this is the
    <a href="https://autoriteitpersoonsgegevens.nl/en/submitting-a-tip-off-or-a-complaint-to-the-ap">Autoriteit Persoonsgegevens</a>.
  </p>

  <h2>Children and policy changes</h2>
  <p>
    Textile is not intended for anyone below Discord's minimum age, including a higher local minimum age. Contact us if
    you believe we have processed a child's data improperly. We publish policy changes here with a new effective date
    and provide any notice or consent required by law before using data for a materially different purpose.
  </p>
</LegalDocument>
