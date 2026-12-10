// Writes every request body's validator as standalone JavaScript, an ES module of functions keyed
// by schema name, to the path given as its argument. Workers refuse code generated at run time, so
// Ajv can't compile a schema there when it's used, as it does in Node; a Worker imports this module
// instead and provides it as `BodyValidators`. Ajv's options and formats are `validateBody`'s own,
// so both report the same errors.
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { _ } from 'ajv'
import { Ajv2020 } from 'ajv/dist/2020.js'
import standaloneCode from 'ajv/dist/standalone/index.js'
import * as ajvFormats from 'ajv-formats'
import { Effect } from 'effect'
import { AJV_OPTIONS } from '../src/dispatch/validate.ts'

const addFormats = (ajvFormats as unknown as { readonly default: (instance: Ajv2020) => void })
  .default

/** Where every definition lives, so each body's root refers into one shared set. */
const DEFINITIONS = 'discord'

/** The module's source: one validator per request body schema that any operation uses. */
export const bodyValidatorsSource = async () => {
  const catalog = Effect.runSync(Effect.provide(OperationCatalog, OperationCatalog.layer))
  const { definitions } = await Effect.runPromise(catalog.schemas)
  const names = [...new Set(catalog.all.flatMap((op) => op.requestBody?.schemaName ?? []))].sort()
  const ajv = new Ajv2020({
    ...AJV_OPTIONS,
    // The formats come from an import, not from a `require` the module would carry.
    code: { source: true, esm: true, formats: _`formats` },
    // Discord's `snowflake` format is unknown to Ajv, and ignored as `validateBody` ignores it.
    logger: false,
  })
  addFormats(ajv)
  ajv.addSchema({ $id: DEFINITIONS, $defs: definitions })
  const code = standaloneCode(
    ajv,
    Object.fromEntries(names.map((name) => [name, `${DEFINITIONS}#/$defs/${name}`])),
  )
  // Ajv still requires its runtime helpers, such as deep equality, which an ES module imports.
  const helpers = new Set(Array.from(code.matchAll(RUNTIME_REQUIRE), ([, helper]) => helper))
  const imports = [...helpers].map(
    (helper) => `import ${helperName(helper)} from 'ajv/dist/runtime/${helper}.js'`,
  )
  return [
    "import { fullFormats as formats } from 'ajv-formats/dist/formats.js'",
    ...imports,
    // A helper is CommonJS marked `__esModule`: Node's default import is its `module.exports`,
    // whose `default` is the function, while a bundler's is that function itself.
    code.replaceAll(RUNTIME_REQUIRE, (_match, helper: string) => {
      const name = helperName(helper)
      return `(${name}.default ?? ${name})`
    }),
    // All of them, keyed by schema name, as `BodyValidators` takes them.
    `export default { ${names.join(', ')} }`,
  ].join('\n')
}

const RUNTIME_REQUIRE = /require\("ajv\/dist\/runtime\/([a-z0-9]+)"\)\.default/g
const helperName = (helper: string) => `ajvRuntime_${helper}`

if (import.meta.main) {
  const [out] = process.argv.slice(2)
  if (out === undefined) throw new Error('Name the file to write: body-validators.ts <out.js>')
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, await bodyValidatorsSource())
}
