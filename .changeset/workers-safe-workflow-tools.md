---
"@textile/server": patch
---

The bundling Worker also compiles one-off scripts (`POST /script`) and finds a source's hard-coded Discord IDs (`POST /ids`), so central on Cloudflare can run scripts and publish workflows without esbuild. Workflow management and the script and workflow tools now load in Workers too; bot hosts behave as before.
