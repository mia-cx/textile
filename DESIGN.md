# OAuth consent

Every sign-in goes straight to Discord. Discord's screen names only Textile's Discord app, so
after it, one server-rendered page asks the person to connect the requesting MCP client: it
names the client, its callback origin, and the Discord account they signed in as. The site's own
sign-in skips that page, because only the site can redeem a code sent to its callback.

Someone without access sees a page instead of the consent page: "You're on the waitlist", with a
link to the Textile Discord server, when signing in put them there, or "You don't have access
yet", with a link to join the waitlist through the site's sign-in. Both also link back to the
client. The site's own sign-in says the same on its `/access` page.

They look like Textile: the site's dark palette and Geist, the trefoil, and violet and amber
glowing behind one panel. Native HTML buttons and links take the violet pill for the next step and
the ruled pill for the way back, side by side on wide screens and stacked on phones, 52px tall.
Colours change over 150ms; nothing moves. No scripts, external resources, custom controls, or
persistent browser session: the font and the mark are inline data URIs. Keyboard focus is a
violet ring. Consent is a security decision, not a dashboard.
