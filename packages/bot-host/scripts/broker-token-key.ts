// Prints the broker's BOT_TOKEN_KEY, derived from TOKEN_VAULT_KEY read on stdin, both in base64.
// The broker opens bot tokens with it and nothing else; ops/production.md pipes it into
// `wrangler secret put BOT_TOKEN_KEY`.
import { text } from 'node:stream/consumers'
import { deriveVaultKeys } from '../src/vault.ts'

const VAULT_KEY_BYTES = 32

const vaultKey = Buffer.from((await text(process.stdin)).trim(), 'base64')
if (vaultKey.length !== VAULT_KEY_BYTES) {
  throw new Error(`TOKEN_VAULT_KEY must be ${VAULT_KEY_BYTES} bytes in base64.`)
}
process.stdout.write(deriveVaultKeys(vaultKey).token.toString('base64'))
