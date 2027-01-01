---
title: Sealed revisions
description: How a published workflow revision proves what it is and may do, without a new secret, and how older revisions get there.
---

Storage's database holds each revision's code, grants, secret names, and whether it uses the bot's
database. The dispatch Worker decides from those what a run may do. So it has to know that they are
what someone published, whoever else can write to that database.

## The seal

Publishing seals the revision's **terms**: the SHA-256 of its code, the SHA-256 of its Activity's
files, its grants, the names of the secrets it reads, and whether it uses the bot's database
(`packages/storage/src/terms.ts`). The seal is an AES-256-GCM envelope like the ones around bot tokens
and workflow secrets, under the same key as workflow secrets. Its authenticated data names the bot,
the workflow, and the revision, so a seal opens for that revision alone.

GCM authenticates what it encrypts, so the envelope serves as the signature. Storage keeps it in
`workflow_revisions.seal` without the key: it can lose a seal, but not make or change one.

| Who | Does | With |
| --- | --- | --- |
| The bot's `Bot` object in the broker | seals what central publishes, and opens seals for the dispatch Worker | `WORKFLOW_SECRET_KEY` |
| A bot host | seals what is published through it | the same key, derived from `TOKEN_VAULT_KEY` |
| The dispatch Worker | checks every revision before it uploads or runs it | no key: it asks the broker |

The check sits in the dispatch Worker because every upload and run starts there, before a run gets a
secret, a database, or a Discord call. It uses the grants, secret names, and database from the seal,
never the columns, to run a revision and to redact the run's record. On upload, it also compares the
code and the Activity's files with their hashes. A run doesn't, since its code was checked as it was
uploaded. An opened seal is kept in memory, so a busy workflow asks the broker once per isolate.

## Why not something else

- **A key of its own.** One more secret to make, keep, and change in two environments. The secret key
  is already where sealing and opening happen, and whoever holds it can read every workflow secret
  anyway.
- **A public-key signature.** It would let the dispatch Worker check without asking the broker, which
  saves one call per isolate, and needs a new key pair.
- **A signature by the publisher's client.** Agents and the dashboard publish through central, and
  people's clients hold no keys.

## Changing the key

A seal is an envelope, so "Changing the vault key" in `ops/production.md` covers it: every key in the list opens it, and bot hosts seal it again under the first one as they
start.

## Revisions from before

They have no seal, and nothing stored proves where they came from. `SEALED_REVISIONS_ONLY` says what
happens to them: `off` runs them from storage's columns, `on` refuses them. A seal that doesn't open is
refused either way.

A person brings them over: `packages/bot-host/scripts/seal-revisions.ts` lists them, and seals exactly
the ones that were checked ("Sealing revisions" in `ops/production.md`). It is not automatic, because sealing vouches for what storage holds at that moment.

## What it doesn't cover

- Which revision is enabled, and a workflow's schedules, events, settings, and saved state. They
  decide when published code runs and what it reads, not what it may do.
- The commands a revision declares, and the list of those registered. They decide how people reach the
  code, not what it may do. Nothing that runs reads them: central sends them to Discord as someone
  enables the revision, and holds no key to open a seal with. So whoever writes to storage can change a
  command's text, or who Discord shows it to, at the next enable, and a handler checks permissions
  itself where they matter.
- What is in a bot's own database.
- Self-hosted bot hosts that run workflows themselves, without the dispatch Worker. They read storage's
  columns, and hold the vault key themselves.
