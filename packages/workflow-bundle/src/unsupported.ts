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

/** `exports`, or `module.exports`: what a CommonJS module exports. */
const isExports = (node: unknown) =>
  identifier(node) === 'exports' ||
  (isNode(node) &&
    node.type === 'MemberExpression' &&
    identifier(node.object) === 'module' &&
    nameOf(node.property, node.computed) === 'exports')

/** `require('textile')`. */
const requiresTextile = (node: unknown) =>
  isNode(node) &&
  node.type === 'CallExpression' &&
  identifier(node.callee) === 'require' &&
  text(nodeList(node.arguments)[0]) === 'textile'

/**
 * The local names a module's exports are bound to: its top-level ES exports, and what CommonJS
 * assigns to `exports.name`, `module.exports.name`, or `module.exports = { … }`. A name bound to
 * another, as esbuild binds `export default lift` to a temporary, counts as that one too.
 */
const exportedLocals = (program: Node) => {
  const body = nodeList(program.body)
  const exported = new Set(
    body.flatMap((statement) => {
      if (statement.type === 'ExportDefaultDeclaration') {
        const declaration = statement.declaration as Node
        return [identifier(declaration) ?? identifier(declaration.id)]
      }
      if (statement.type !== 'ExportNamedDeclaration' || statement.source != null) return []
      const declaration = statement.declaration as Node | null
      const declared =
        declaration?.type === 'VariableDeclaration'
          ? nodeList(declaration.declarations).map(({ id }) => identifier(id))
          : [identifier(declaration?.id)]
      return [...declared, ...nodeList(statement.specifiers).map(({ local }) => identifier(local))]
    }),
  )
  for (const node of nodes(program)) {
    if (node.type !== 'AssignmentExpression') continue
    const [left, right] = [node.left as Node, node.right as Node]
    if (left.type === 'MemberExpression' && isExports(left.object)) {
      exported.add(identifier(right))
    } else if (isExports(left) && right.type === 'ObjectExpression') {
      for (const { value } of nodeList(right.properties)) exported.add(identifier(value))
    }
  }
  /** Each top-level `const a = b`, as a → b. */
  const aliases = new Map<string, string>()
  for (const statement of body) {
    if (statement.type !== 'VariableDeclaration') continue
    for (const { id, init } of nodeList(statement.declarations)) {
      const [alias, target] = [identifier(id), identifier(init)]
      if (alias !== undefined && target !== undefined) aliases.set(alias, target)
    }
  }
  for (const name of exported) {
    const target = name === undefined ? undefined : aliases.get(name)
    // A Set visits what is added while it is iterated, so chains of aliases resolve.
    if (target !== undefined) exported.add(target)
  }
  exported.delete(undefined)
  return exported as ReadonlySet<string>
}

/**
 * What binds Textile's `schedule`: `import { schedule } from 'textile'` and
 * `const { schedule } = require('textile')` bind it, and a namespace or default import, or
 * `const textile = require('textile')`, binds the module whose `schedule` it is.
 */
const textileBindings = (program: Node) => {
  const schedule = new Set<string>()
  const modules = new Set<string>()
  for (const node of nodes(program)) {
    if (node.type === 'ImportDeclaration' && text(node.source) === 'textile') {
      for (const specifier of nodeList(node.specifiers)) {
        const local = identifier(specifier.local) ?? ''
        if (specifier.type !== 'ImportSpecifier') modules.add(local)
        else if (nameOf(specifier.imported, false) === 'schedule') schedule.add(local)
      }
    }
    if (node.type !== 'VariableDeclarator' || !requiresTextile(node.init)) continue
    const id = node.id as Node
    const whole = identifier(id)
    if (whole !== undefined) modules.add(whole)
    for (const property of id.type === 'ObjectPattern' ? nodeList(id.properties) : []) {
      const local = identifier(property.value)
      if (nameOf(property.key, property.computed) === 'schedule' && local !== undefined) {
        schedule.add(local)
      }
    }
  }
  return { schedule, modules }
}

/** Whether `callee` is Textile's `schedule`, by what `bindings` bound. */
const callsSchedule = (callee: Node, bindings: ReturnType<typeof textileBindings>) => {
  if (bindings.schedule.has(identifier(callee) ?? '')) return true
  if (callee.type !== 'MemberExpression' || nameOf(callee.property, callee.computed) !== 'schedule')
    return false
  return bindings.modules.has(identifier(callee.object) ?? '') || requiresTextile(callee.object)
}

/** Whether `handler` names an export: an exported binding, or `exports.name` itself. */
const isExport = (handler: Node, exported: ReadonlySet<string>) => {
  const name = identifier(handler)
  if (name !== undefined) return exported.has(name)
  return handler.type === 'MemberExpression' && isExports(handler.object)
}

/** How a handler that isn't an export reads in an error: its name, or its code, cut short. */
const HANDLER_SHOWN_CHARS = 40

/**
 * The handlers passed to `schedule()` from 'textile', imported or required, that aren't exports,
 * as the source names them. A later run calls the handler by its export name, so a closure or an unexported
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
  const exported = exportedLocals(program)
  const bindings = textileBindings(program)
  const handlers = new Set<string>()
  for (const node of nodes(program)) {
    if (node.type !== 'CallExpression' || !callsSchedule(node.callee as Node, bindings)) continue
    const [, handler] = nodeList(node.arguments)
    if (handler === undefined || isExport(handler, exported)) continue
    const name = identifier(handler)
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
