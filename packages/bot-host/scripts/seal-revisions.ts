// Seals the workflow revisions published before revisions were sealed, once, before
// SEALED_REVISIONS_ONLY is turned on (ops/production.md). Reads TOKEN_VAULT_KEY on stdin, and where
// storage is from STORAGE_URL, STORAGE_SECRET, and, where Access guards it, STORAGE_ACCESS_CLIENT_ID
// and STORAGE_ACCESS_CLIENT_SECRET.
//
// Alone, it only lists them, for someone to check that each is one they know, and prints a
// fingerprint of the list, code and grants included. With `--seal <fingerprint>`, it seals them if
// they are still exactly those.
import { createHash } from 'node:crypto'
import { text } from 'node:stream/consumers'
import { connectStorage, type RevisionTerms, sealContext, termsOf } from '@textile/storage'
import { createSecretVault, parseVaultKeys } from '../src/vault.ts'

const {
  STORAGE_URL: url = '',
  STORAGE_SECRET: secret = '',
  STORAGE_ACCESS_CLIENT_ID: clientId = '',
  STORAGE_ACCESS_CLIENT_SECRET: clientSecret = '',
} = process.env
const [flag, checked] = process.argv.slice(2)
if (flag !== undefined && (flag !== '--seal' || checked === undefined)) {
  throw new Error('Run it alone to list unsealed revisions, or with --seal and its fingerprint.')
}

const { key } = parseVaultKeys((await text(process.stdin)).trim())
const storage = await connectStorage({
  url,
  secret,
  ...(clientId !== '' && { access: { clientId, clientSecret } }),
})
const vault = createSecretVault(key, storage, { derivedKeys: true })
const say = (line: string) => process.stdout.write(`${line}\n`)

const found: Array<{ readonly botId: string; workflowId: string; revision: number }> = []
const terms: RevisionTerms[] = []
const hash = createHash('sha256')
for (const unsealed of await storage.unsealedRevisions()) {
  const { botId, workflowId, name, revision, enabled, publishedBy, publishedAt } = unsealed
  const stored = await storage.loadWorkflowRevision(botId, name, revision)
  // Deleted, or replaced under its name, since it was listed.
  if (stored?.workflowId !== workflowId) continue
  const files = stored.activity ? await storage.loadActivityFiles(workflowId, revision) : []
  const of = termsOf(stored, files)
  found.push({ botId, workflowId, revision })
  terms.push(of)
  hash.update(`${sealContext(unsealed)} ${JSON.stringify(of)}\n`)
  say(
    `${enabled ? 'enabled' : 'kept   '}  bot ${botId}  ${name}  revision ${revision}  published ${publishedAt.toISOString()} by ${publishedBy}`,
  )
  say(
    `         grants ${JSON.stringify(of.grants)}  secrets ${JSON.stringify(of.secrets)}  database ${of.database}`,
  )
}
const fingerprint = hash.digest('hex')
say(`${found.length} unsealed revision(s), fingerprint ${fingerprint}`)

if (flag !== undefined) {
  if (checked !== fingerprint) {
    throw new Error(
      'These are not the revisions you checked. Check them again; nothing was sealed.',
    )
  }
  let sealed = 0
  for (const [index, revision] of found.entries()) {
    const of = terms[index]
    if (of === undefined) continue
    const seal = await vault.sealTerms(revision, of)
    if (await storage.sealRevision(revision.workflowId, revision.revision, null, seal)) sealed += 1
  }
  say(`Sealed ${sealed} of them.`)
}
await storage.close()
