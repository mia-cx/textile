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

/** What a name or an expression is, as far as Textile's `schedule` goes. */
type Kind = 'schedule' | 'textile' | 'other'

/** The names one function, block, or the module declares, in its enclosing scopes' chain. */
interface Scope {
  readonly parent: Scope | undefined
  /** Each name's kind, worked out on first use, since an initializer can name later bindings. */
  readonly names: Map<string, () => Kind>
}

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

/** What an expression is in `scope`: `schedule`, the `textile` module, or anything else. */
const kindOf = (scope: Scope, node: unknown): Kind => {
  const name = identifier(node)
  if (name !== undefined) {
    for (let at: Scope | undefined = scope; at !== undefined; at = at.parent) {
      const kind = at.names.get(name)
      if (kind !== undefined) return kind()
    }
    // A global, such as a `schedule` of the platform's own, is none of Textile's.
    return 'other'
  }
  if (requiresTextile(node)) return 'textile'
  return isNode(node) &&
    node.type === 'MemberExpression' &&
    nameOf(node.property, node.computed) === 'schedule' &&
    kindOf(scope, node.object) === 'textile'
    ? 'schedule'
    : 'other'
}

/** Declare `name` in `scope` as `kind`, worked out once, and `other` while it is being. */
const declare = (scope: Scope, name: string | undefined, kind: () => Kind = () => 'other') => {
  if (name === undefined) return
  let known: Kind | undefined
  scope.names.set(name, () => {
    if (known !== undefined) return known
    known = 'other'
    known = kind()
    return known
  })
}

/** Every name a binding pattern declares, such as `{ a, b: [c] = [], ...d }`. */
const patternNames = (pattern: unknown): ReadonlyArray<string> => {
  const names: string[] = []
  for (const stack = [pattern]; stack.length > 0; ) {
    const node = stack.pop()
    if (!isNode(node)) continue
    if (node.type === 'Identifier') names.push(String(node.name))
    else if (node.type === 'ObjectPattern') stack.push(...nodeList(node.properties))
    else if (node.type === 'Property') stack.push(node.value)
    else if (node.type === 'ArrayPattern') stack.push(...nodeList(node.elements))
    else if (node.type === 'AssignmentPattern') stack.push(node.left)
    else if (node.type === 'RestElement') stack.push(node.argument)
  }
  return names
}

/**
 * Declare what `const <id> = <init>` binds: `textile` for the module required or aliased whole,
 * `schedule` for it taken out by destructuring, `require('textile').schedule`, or an alias.
 */
const declareVariable = (scope: Scope, { id, init }: Node) => {
  const target = id as Node
  if (target.type === 'Identifier')
    return declare(scope, String(target.name), () => kindOf(scope, init))
  for (const property of target.type === 'ObjectPattern' ? nodeList(target.properties) : [target]) {
    const value = property.type === 'Property' ? (property.value as Node) : undefined
    const local = identifier(value?.type === 'AssignmentPattern' ? value.left : value)
    const takesSchedule =
      local !== undefined && nameOf(property.key, property.computed) === 'schedule'
    for (const name of patternNames(property)) {
      declare(scope, name, () =>
        takesSchedule && name === local && kindOf(scope, init) === 'textile' ? 'schedule' : 'other',
      )
    }
  }
}

/** What an import specifier binds: Textile's `schedule`, the module whole, or anything else. */
const importedKind = (declaration: Node, specifier: Node): Kind => {
  if (text(declaration.source) !== 'textile') return 'other'
  if (specifier.type !== 'ImportSpecifier') return 'textile'
  return nameOf(specifier.imported, false) === 'schedule' ? 'schedule' : 'other'
}

/** Declare a statement list's own bindings in `scope`: all but its `var`s. */
const declareLexical = (scope: Scope, statements: ReadonlyArray<Node>) => {
  for (const statement of statements) {
    const declared =
      statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
        ? (statement.declaration as Node | null)
        : statement
    if (declared?.type === 'VariableDeclaration' && declared.kind !== 'var') {
      for (const declarator of nodeList(declared.declarations)) declareVariable(scope, declarator)
    } else if (declared?.type === 'FunctionDeclaration' || declared?.type === 'ClassDeclaration') {
      declare(scope, identifier(declared.id))
    } else if (declared?.type === 'ImportDeclaration') {
      for (const specifier of nodeList(declared.specifiers)) {
        const kind = importedKind(declared, specifier)
        declare(scope, identifier(specifier.local), () => kind)
      }
    }
  }
}

/** Declare in a function's or the module's `scope` every `var` in `body`, outside nested functions. */
const declareVars = (scope: Scope, body: ReadonlyArray<Node>) => {
  for (const stack = [...body]; stack.length > 0; ) {
    const node = stack.pop()
    if (node === undefined || FUNCTIONS.has(node.type)) continue
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const declarator of nodeList(node.declarations)) declareVariable(scope, declarator)
    }
    for (const value of Object.values(node))
      stack.push(...nodeList(Array.isArray(value) ? value : [value]))
  }
}

/** A scope inside `parent` that declares `statements`'s own bindings. */
const blockScope = (parent: Scope, statements: ReadonlyArray<Node>): Scope => {
  const scope: Scope = { parent, names: new Map() }
  declareLexical(scope, statements)
  return scope
}

/** A scope inside `parent` that declares `params`, by their patterns. */
const paramScope = (parent: Scope, params: ReadonlyArray<unknown>): Scope => {
  const scope: Scope = { parent, names: new Map() }
  for (const param of params) for (const name of patternNames(param)) declare(scope, name)
  return scope
}

/** The scope a function's parameters and body run in, and what to walk in it. */
const functionScope = (node: Node, parent: Scope) => {
  const params = nodeList(node.params)
  const scope = paramScope(parent, params)
  // A function expression's own name is its own; a declaration's is its scope's.
  if (node.type === 'FunctionExpression') declare(scope, identifier(node.id))
  const body = node.body as Node
  if (body.type !== 'BlockStatement') return { scope, children: [...params, body] }
  const statements = nodeList(body.body)
  declareVars(scope, statements)
  declareLexical(scope, statements)
  return { scope, children: [...params, ...statements] }
}

/** The scope `node`'s children run in, inside `parent`'s, and the children to walk. */
const enter = (node: Node, parent: Scope) => {
  if (FUNCTIONS.has(node.type)) return functionScope(node, parent)
  const children = Object.values(node).flatMap((value) =>
    nodeList(Array.isArray(value) ? value : [value]),
  )
  if (node.type === 'BlockStatement' || node.type === 'StaticBlock') {
    return { scope: blockScope(parent, nodeList(node.body)), children }
  }
  if (node.type === 'SwitchStatement') {
    const cases = nodeList(node.cases).flatMap(({ consequent }) => nodeList(consequent))
    return { scope: blockScope(parent, cases), children }
  }
  if (node.type === 'CatchClause') return { scope: paramScope(parent, [node.param]), children }
  if (/^For(In|Of)?Statement$/.test(node.type)) {
    const head = (node.type === 'ForStatement' ? node.init : node.left) as Node | null
    return {
      scope: blockScope(parent, head?.type === 'VariableDeclaration' ? [head] : []),
      children,
    }
  }
  return { scope: parent, children }
}

/**
 * Every call of Textile's `schedule` in `program`, however it is reached: imported, required,
 * taken from the module, or aliased. Each call's callee is resolved in its own scope, so a
 * function's own `schedule`, such as a parameter, is never taken for Textile's. Walked without
 * recursion, as `nodes` is.
 */
const scheduleCalls = (program: Node): ReadonlyArray<Node> => {
  const calls: Node[] = []
  const top: Scope = { parent: undefined, names: new Map() }
  const statements = nodeList(program.body)
  declareVars(top, statements)
  declareLexical(top, statements)
  const stack: Array<readonly [Node, Scope]> = statements.map((node) => [node, top] as const)
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, scope] = next
    if (node.type === 'CallExpression' && kindOf(scope, node.callee) === 'schedule') {
      calls.push(node)
    }
    const inner = enter(node, scope)
    for (const child of inner.children) stack.push([child, inner.scope])
  }
  return calls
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
 * The handlers passed to Textile's `schedule()` (`scheduleCalls`) that aren't exports, as the
 * source names them. A later run calls the handler by its export name, so a closure or an unexported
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
  const handlers = new Set<string>()
  for (const node of scheduleCalls(program)) {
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
