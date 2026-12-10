/**
 * Every request body's validator, compiled at build time by
 * packages/discord-api/scripts/body-validators.ts into `.generated/`, which wrangler.jsonc's
 * `alias` names. Workers refuse code generated at run time, so Ajv can't compile them here.
 */
declare module 'textile:body-validators' {
  import type { BodyValidator } from '@textile/discord-api/relay'

  const validators: Readonly<Record<string, BodyValidator>>
  export default validators
}
