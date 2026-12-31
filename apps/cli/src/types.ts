import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readConfig } from './config.ts'

/** Where a project keeps the declarations, which TypeScript finds by itself. */
export const TYPES_DIRECTORY = 'textile-types'
const SHIPPED = new URL('../types/', import.meta.url)

/**
 * Write what Textile adds to a workflow's code into the project in `directory`, for editors and
 * `tsc`, with the secrets its textile.toml declares. It takes two files: TypeScript declares the
 * `textile` module, which no package holds, and adds to discord.js in different kinds of file.
 */
export const writeTypes = async (directory: string) => {
  const { workflows } = await readConfig(directory)
  const secrets = [...new Set(workflows.flatMap(({ secrets }) => secrets))].sort()
  const project = await readFile(new URL('project.d.ts', SHIPPED), 'utf8')
  const declared = [
    '',
    "declare module 'textile' {",
    '  interface DeclaredSecrets {',
    ...secrets.map((name) => `    ${JSON.stringify(name)}: string`),
    '  }',
    '}',
    '',
  ]
  const target = join(directory, TYPES_DIRECTORY)
  await mkdir(target, { recursive: true })
  await copyFile(new URL('textile.d.ts', SHIPPED), join(target, 'textile.d.ts'))
  await writeFile(join(target, 'project.d.ts'), project + declared.join('\n'))
}
