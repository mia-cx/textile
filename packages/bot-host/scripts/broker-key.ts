// Prints one of the broker's keys, BOT_TOKEN_KEY or WORKFLOW_SECRET_KEY as the argument names it,
// derived from TOKEN_VAULT_KEY read on stdin, both in base64. The broker opens bot tokens or
// workflow secrets with them and nothing else; ops/production.md pipes each into
// `wrangler secret put`.
import { text } from 'node:stream/consumers'
import { BROKER_KEYS, deriveVaultKeys } from '../src/vault.ts'

const VAULT_KEY_BYTES = 32

const name = process.argv[2] ?? ''
if (!(name in BROKER_KEYS)) {
  throw new Error(`Name a broker key: ${Object.keys(BROKER_KEYS).join(' or ')}.`)
}
const vaultKey = Buffer.from((await text(process.stdin)).trim(), 'base64')
if (vaultKey.length !== VAULT_KEY_BYTES) {
  throw new Error(`TOKEN_VAULT_KEY must be ${VAULT_KEY_BYTES} bytes in base64.`)
}
const kind = BROKER_KEYS[name as keyof typeof BROKER_KEYS]
process.stdout.write(deriveVaultKeys(vaultKey)[kind].toString('base64'))
