---
"@textile/web": minor
---

The site signs people in through an auth server behind Cloudflare Access: set `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET` to a service token, and its requests to `/register` and `/token` carry it. The operating docs cover running central and bot hosts on GKE behind a Cloudflare Tunnel, and the login helper and stdio bridge send an Access service token from `TEXTILE_ACCESS_CLIENT_ID` and `TEXTILE_ACCESS_CLIENT_SECRET`.
