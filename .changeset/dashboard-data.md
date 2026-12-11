---
"@textile/auth-server": minor
"@textile/web": minor
---

The dashboard shows a workflow's data and lets its manager change it. A workflow's page shows its HTTP route's public URL, the work it scheduled with `schedule()` with a way to cancel each, and its stored values a page at a time, to edit as JSON, delete, or add. A bot's page lists its secrets by name, with a form to set one and a way to delete each; no value is ever shown. Every change keeps the limits and rules the workflows and tools have: values must be JSON within the workflow's KV limits, and secret names follow the tools' rule.
