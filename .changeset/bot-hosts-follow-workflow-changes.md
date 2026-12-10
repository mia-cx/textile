---
"@textile/server": patch
---

Bot hosts follow workflow changes made elsewhere: the storage Worker marks each push that enables, disables, or deletes a workflow, and every bot host reads that bot's enabled revisions again, so its events reach the revisions that run now and its routes answer for them, writing nothing back. A bot host downloads a revision's bundle only for a bot it has run, so the rest wait for their first event. After the push was lost and comes back, bot hosts read every bot's again. Deploy the storage Worker before the bot hosts that rely on the mark; older storage just doesn't send it.
