import { parse } from 'acorn'
import type { Esbuild } from './bundle.ts'

const COLLECTOR_ISSUE =
  'source: collectors and awaitMessages wait for later events, but each event runs in a fresh isolate, so they never fire. Handle the later event in its own listener.'

/** discord.js names that collect later events: collector classes and the methods that make one. */
const COLLECTORS = new Set([
  'MessageCollector',
  'ReactionCollector',
  'InteractionCollector',
  'createMessageCollector',
  'createReactionCollector',
  'createMessageComponentCollector',
  'awaitMessages',
  'awaitReactions',
  'awaitMessageComponent',
  'awaitModalSubmit',
])

type Node = { readonly type: string } & Readonly<Record<string, unknown>>

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'

/** Every node under `root`, without recursion, so deep nesting can't overflow the stack. */
function* nodes(root: Node) {
  const stack = [root]
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    yield node
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value])
        if (isNode(child)) stack.push(child)
    }
  }
}

const text = (node: unknown) =>
  isNode(node) && node.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined

/** A property's or member's name: `a.name`, `a['name']`, `{ name: … }`, `{ 'name': … }`. */
const nameOf = (key: unknown, computed: unknown) =>
  computed !== true && isNode(key) && key.type === 'Identifier' ? String(key.name) : text(key)

/**
 * A collector reached as a member, `channel.awaitMessages` or `discord.MessageCollector`, or taken
 * out by destructuring, `const { MessageCollector: C } = discord`. A data key of the same name isn't.
 */
const collects = (node: Node) => {
  if (node.type === 'MemberExpression') {
    return COLLECTORS.has(nameOf(node.property, node.computed) ?? '')
  }
  return (
    node.type === 'ObjectPattern' &&
    (node.properties as ReadonlyArray<Node>).some(
      (property) =>
        property.type === 'Property' &&
        COLLECTORS.has(nameOf(property.key, property.computed) ?? ''),
    )
  )
}

/** The compiled source's syntax tree, or undefined for what acorn can't read, like deep nesting. */
const syntaxOf = (code: string) => {
  try {
    // CommonJS allows a top-level return.
    return parse(code, { ecmaVersion: 'latest', allowReturnOutsideFunction: true })
  } catch {
    return undefined
  }
}

/**
 * The syntax tree of `source` compiled to CommonJS, or undefined when it does not compile or the
 * parser can't read it; bundling decides whether such source publishes.
 */
const compiledSyntax = async (source: string, { transform }: Pick<Esbuild, 'transform'>) => {
  // CommonJS output turns every imported binding into a property of its module, `a.MessageCollector`.
  const compiled = await transform(source, {
    loader: 'ts',
    format: 'cjs',
    // The bundle's target, which lowers syntax acorn can't read yet, such as decorators.
    target: 'es2023',
    logLevel: 'silent',
  }).catch(() => undefined)
  const syntax = compiled === undefined ? undefined : syntaxOf(compiled.code)
  return syntax as unknown as Node | undefined
}

/**
 * What in a workflow's own source can't work when each event runs in a fresh isolate: collectors
 * and `awaitMessages`. Read from its syntax, so text that only mentions them
 * passes, and names reached through an import alias or namespace are caught. Code that builds the
 * call at runtime, or a dependency that makes it, still gets past. Source that does not compile,
 * or that the parser can't read, yields nothing here; bundling decides whether it publishes.
 */
export const unsupportedUses = async (
  source: string,
  esbuild: Pick<Esbuild, 'transform'>,
): Promise<ReadonlyArray<string>> => {
  const syntax = await compiledSyntax(source, esbuild)
  if (syntax === undefined) return []
  for (const node of nodes(syntax)) {
    if (collects(node)) return [COLLECTOR_ISSUE]
  }
  return []
}

const nodeList = (value: unknown) => (Array.isArray(value) ? value.filter(isNode) : [])
const identifier = (node: unknown) =>
  isNode(node) && node.type === 'Identifier' ? String(node.name) : undefined

/** The local names a module's top-level exports are bound to. */
const exportedLocals = (body: ReadonlyArray<Node>) =>
  new Set(
    body
      .flatMap((statement) => {
        if (statement.type === 'ExportDefaultDeclaration') {
          return [identifier((statement.declaration as Node).id)]
        }
        if (statement.type !== 'ExportNamedDeclaration' || statement.source != null) return []
        const declaration = statement.declaration as Node | null
        const declared =
          declaration?.type === 'VariableDeclaration'
            ? nodeList(declaration.declarations).map(({ id }) => identifier(id))
            : [identifier(declaration?.id)]
        return [
          ...declared,
          ...nodeList(statement.specifiers).map(({ local }) => identifier(local)),
        ]
      })
      .filter((name) => name !== undefined),
  )

/** What `import … from 'textile'` binds: `schedule` itself, and the module as a whole. */
const textileImports = (body: ReadonlyArray<Node>) => {
  const schedule = new Set<string>()
  const modules = new Set<string>()
  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration' || text(statement.source) !== 'textile') continue
    for (const specifier of nodeList(statement.specifiers)) {
      const local = identifier(specifier.local) ?? ''
      if (specifier.type !== 'ImportSpecifier') modules.add(local)
      else if (nameOf(specifier.imported, false) === 'schedule') schedule.add(local)
    }
  }
  return { schedule, modules }
}

/** How a handler that isn't an export reads in an error: its name, or its code, cut short. */
const HANDLER_SHOWN_CHARS = 40

/**
 * The handlers passed to `schedule()` from 'textile' that aren't top-level exports, as the source
 * names them. A later run calls the handler by its export name, so a closure or an unexported
 * function can't run. Read from the syntax, as `unsupportedUses` is; a call built at runtime gets
 * past, and `schedule()` itself refuses it then.
 */
export const unexportedHandlers = async (
  source: string,
  { transform }: Pick<Esbuild, 'transform'>,
): Promise<ReadonlyArray<string>> => {
  const compiled = await transform(source, {
    loader: 'ts',
    format: 'esm',
    target: 'es2023',
    logLevel: 'silent',
  }).catch(() => undefined)
  if (compiled === undefined) return []
  let program: Node
  try {
    program = parse(compiled.code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
    }) as unknown as Node
  } catch {
    return []
  }
  const body = nodeList(program.body)
  const exported = exportedLocals(body)
  const imports = textileImports(body)
  if (imports.schedule.size === 0 && imports.modules.size === 0) return []
  const handlers = new Set<string>()
  for (const node of nodes(program)) {
    if (node.type !== 'CallExpression') continue
    const callee = node.callee as Node
    const schedules =
      imports.schedule.has(identifier(callee) ?? '') ||
      (callee.type === 'MemberExpression' &&
        imports.modules.has(identifier(callee.object) ?? '') &&
        nameOf(callee.property, callee.computed) === 'schedule')
    const [, handler] = nodeList(node.arguments)
    if (!schedules || handler === undefined) continue
    const name = identifier(handler)
    if (name !== undefined && exported.has(name)) continue
    const code = compiled.code
      .slice(Number(handler.start), Number(handler.end))
      .replace(/\s+/g, ' ')
    handlers.add(
      name ?? (code.length > HANDLER_SHOWN_CHARS ? `${code.slice(0, HANDLER_SHOWN_CHARS)}…` : code),
    )
  }
  return [...handlers]
}

/** A Discord ID: a snowflake, 17 to 20 digits, standing alone or inside text like `<@&id>`. */
const SNOWFLAKE = /(?<!\d)\d{17,20}(?!\d)/g

/** The text of a string, template, or number literal; a number past 2^53 as compiling rounded it. */
const literalText = (node: Node) => {
  if (node.type === 'TemplateElement') return (node.value as { cooked?: string }).cooked
  if (node.type !== 'Literal') return undefined
  return typeof node.value === 'string' ? node.value : String(node.raw)
}

/**
 * The Discord IDs written into a workflow's own literals, such as a role in `'5234…'` or a channel
 * in `` `/channels/1234…/messages` ``, in order and without repeats. Comments don't count. A
 * workflow with these likely serves the one server it was written for.
 */
export const hardCodedIds = async (
  source: string,
  esbuild: Pick<Esbuild, 'transform'>,
): Promise<ReadonlyArray<string>> => {
  const syntax = await compiledSyntax(source, esbuild)
  if (syntax === undefined) return []
  const ids = new Set<string>()
  for (const node of nodes(syntax)) {
    for (const [id] of (literalText(node) ?? '').matchAll(SNOWFLAKE)) ids.add(id)
  }
  return [...ids]
}
