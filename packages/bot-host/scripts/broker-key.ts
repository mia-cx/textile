// Prints one of the broker's keys, BOT_TOKEN_KEY or WORKFLOW_SECRET_KEY as the argument names it,
// derived from TOKEN_VAULT_KEY read on stdin, both in base64. While the vault key is changed, it
// holds several with commas between, and so does what this prints, in the same order. The broker
// opens bot tokens or workflow secrets with them and nothing else; ops/production.md pipes each into
// `wrangler secret put`.
import { text } from 'node:stream/consumers'
import { BROKER_KEYS, deriveVaultKeys, parseVaultKeys } from '../src/vault.ts'

const name = process.argv[2] ?? ''
if (!(name in BROKER_KEYS)) {
  throw new Error(`Name a broker key: ${Object.keys(BROKER_KEYS).join(' or ')}.`)
}
const kind = BROKER_KEYS[name as keyof typeof BROKER_KEYS]
const { key, alsoOpens } = parseVaultKeys((await text(process.stdin)).trim())
process.stdout.write(
  [key, ...alsoOpens].map((vaultKey) => deriveVaultKeys(vaultKey)[kind].toString('base64')).join(),
)
