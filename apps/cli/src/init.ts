import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CONFIG_FILE } from './config.ts'
import { RelayError } from './relay.ts'
import { TYPES_DIRECTORY, writeTypes } from './types.ts'

/**
 * Answers a mention: that needs no slash command to register and no privileged intent to turn on,
 * so the bot works on its first deploy.
 */
const BOT = `import { Client, Events, GatewayIntentBits } from 'discord.js'

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
})

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !client.user) return
  if (message.mentions.users.has(client.user.id)) await message.reply('Hello!')
})
`

const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`

const filesFor = (applicationId: string) => ({
  [CONFIG_FILE]: `application_id = "${applicationId}"

[workflows.hello]
main = "src/hello.ts"
grants = { families = ["message"] }
`,
  'src/hello.ts': BOT,
  'package.json': json({
    private: true,
    type: 'module',
    dependencies: { 'discord.js': '^14.27.0' },
    devDependencies: { '@types/node': '^24.10.1', typescript: '^7.0.2' },
  }),
  'tsconfig.json': json({
    compilerOptions: {
      strict: true,
      module: 'esnext',
      moduleResolution: 'bundler',
      target: 'es2023',
      lib: ['es2023'],
      types: ['node'],
      noEmit: true,
      skipLibCheck: true,
    },
  }),
  // `textile dev` reads secrets from .env.<environment>, and keeps its database in .textile.
  '.gitignore': 'node_modules\n.env*\n.textile\n',
})

/** Write `text` to `path` unless there is a file already. Resolves whether it did. */
const writeNew = async (path: string, text: string) => {
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(path, text, { flag: 'wx' })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

/**
 * Start a bot for application `applicationId` in `directory`, keeping every file that exists.
 * textile.toml goes first, so a project that has one stays as it is.
 */
export const init = async (
  directory: string,
  applicationId: string,
  print: (line: string) => void,
) => {
  for (const [name, text] of Object.entries(filesFor(applicationId))) {
    const written = await writeNew(join(directory, name), text)
    if (!written && name === CONFIG_FILE) {
      throw new RelayError(`${CONFIG_FILE} exists, so this project already uses Textile.`)
    }
    print(written ? `Wrote ${name}` : `Kept your ${name}`)
  }
  await writeTypes(directory)
  print(`Wrote ${TYPES_DIRECTORY}/`)
  print('Next, run npm install, then textile deploy.')
}
