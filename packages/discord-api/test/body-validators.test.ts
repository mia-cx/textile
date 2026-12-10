import { execFile } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { OperationCatalog } from '@mia-cx/discord-catalog'
import { Effect } from 'effect'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { bodyValidatorsSource } from '../scripts/body-validators.ts'
import { type BodyValidator, BodyValidators, validateBody } from '../src/dispatch/validate.ts'

/**
 * Workers refuse code generated at run time, so a Worker validates request bodies with validators
 * compiled ahead of time. They must judge every body as Ajv compiling at run time does.
 */
const run = promisify(execFile)
// Beside the package's own node_modules, so the module's imports of Ajv resolve.
const DIRECTORY = new URL('../node_modules/.cache/body-validators/', import.meta.url)
const MODULE = new URL('validators.js', DIRECTORY)

const catalog = Effect.runSync(Effect.provide(OperationCatalog, OperationCatalog.layer))
const withBodies = catalog.all.filter((op) => op.requestBody?.schemaName !== undefined)
let compiled: Readonly<Record<string, BodyValidator>>

beforeAll(async () => {
  await mkdir(DIRECTORY, { recursive: true })
  await writeFile(MODULE, await bodyValidatorsSource())
  compiled = (await import(MODULE.href)).default
}, 120_000)

afterAll(() => rm(DIRECTORY, { recursive: true, force: true }))

/** Bodies that miss, mistype, and overflow common fields, and ones that aren't objects at all. */
const BODIES: ReadonlyArray<unknown> = [
  {},
  { name: 5, content: 7, type: 'nope', id: 'not-a-snowflake', nick: 'x'.repeat(5000) },
  { name: 'ok', description: 'ok', content: 'hello', embeds: [{ title: 5 }], flags: -1 },
  [],
  'text',
  null,
]

it('judges every body of every operation as validators compiled at run time do', async () => {
  expect(withBodies).not.toHaveLength(0)
  let refused = 0
  for (const op of withBodies) {
    const schema = await Effect.runPromise(catalog.bodySchema(op.operationId))
    for (const body of BODIES) {
      const atRunTime = Effect.runSync(Effect.exit(validateBody(op, body, schema)))
      const ahead = Effect.runSync(
        Effect.exit(
          validateBody(op, body, schema).pipe(Effect.provideService(BodyValidators, compiled)),
        ),
      )
      expect(ahead, `${op.operationId} with ${JSON.stringify(body)}`).toEqual(atRunTime)
      if (atRunTime._tag === 'Failure') refused += 1
    }
  }
  // The comparisons include refusals, whose issues must match too, and acceptances.
  expect(refused).toBeGreaterThan(withBodies.length * 3)
  expect(refused).toBeLessThan(withBodies.length * BODIES.length)
}, 120_000)

it('validates where code generated from strings is refused, as in Workers', async () => {
  const script = (validate: string) =>
    run(
      process.execPath,
      [
        '--disallow-code-generation-from-strings',
        '--input-type=module',
        '--eval',
        `${validate}\nprocess.stdout.write(String(validate({ content: 5 })))`,
      ],
      { cwd: new URL('../', import.meta.url).pathname },
    )
  const ahead = await script(
    `const { MessageCreateRequest: validate } = await import(${JSON.stringify(MODULE.href)})`,
  )
  expect(ahead.stdout).toBe('false')
  // Compiling there, as `validateBody` does without them, fails: the flag is what Workers impose.
  await expect(
    script(
      `const { Ajv2020 } = await import('ajv/dist/2020.js')\nconst validate = new Ajv2020().compile({ type: 'object' })`,
    ),
  ).rejects.toThrow(/Code generation from strings disallowed/)
})

it("dies rather than blaming the agent when a body's validator wasn't compiled", () => {
  const op = withBodies[0]
  if (op === undefined) throw new Error('No operation takes a body')
  const exit = Effect.runSync(
    Effect.exit(validateBody(op, {}, {}).pipe(Effect.provideService(BodyValidators, {}))),
  )
  expect(exit._tag === 'Failure' && String(exit.cause)).toContain('No body validator was compiled')
})
