---
"@textile/auth-server": patch
"@textile/dispatch": patch
"@textile/server": patch
---

Publishing a workflow now stores the features it declares with `defineSettings` with its revision, so Textile can show them outside Discord. Publish a workflow once more to have its features stored; until then it runs and answers its slash commands as before.
