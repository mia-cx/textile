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
const syntaxOf = (code: string, sourceType?: 'module') => {
  try {
    // CommonJS allows a top-level return.
    const options = { ecmaVersion: 'latest', allowReturnOutsideFunction: true } as const
    return parse(
      code,
      sourceType === undefined ? options : { ...options, sourceType },
    ) as unknown as Node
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
  return compiled === undefined ? undefined : syntaxOf(compiled.code)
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
const children = (node: Node) =>
  Object.values(node).flatMap((value) => nodeList(Array.isArray(value) ? value : [value]))
const identifier = (node: unknown) =>
  isNode(node) && node.type === 'Identifier' ? String(node.name) : undefined

/**
 * A binding as the publish check sees it. `schedule` is certainly Textile's: imported by name, or
 * a `const` destructured from `require('textile')` or set to `require('textile').schedule`.
 * `namespace` is `import * as textile from 'textile'`. `function` is a function that a `function`
 * declaration or a `const` binds outside an export statement. Anything else, such as a `let` or
 * `var`, which can be reassigned, is `other`.
 */
type Binding = 'schedule' | 'namespace' | 'function' | 'other'

/** The names one function, block, or the module declares, inside its enclosing scope. */
interface Scope {
  readonly parent: Scope | undefined
  /** Each name's binding, read when used, since a later declaration can shadow `require`. */
  readonly names: Map<string, () => Binding>
}

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
/** A handler written in the call itself, which no export can be. */
const LITERAL_HANDLERS = new Set([
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ClassExpression',
])

const lookup = (scope: Scope, name: string): Binding | undefined => {
  for (let at: Scope | undefined = scope; at !== undefined; at = at.parent) {
    const binding = at.names.get(name)
    if (binding !== undefined) return binding()
  }
  return undefined
}

const declare = (
  scope: Scope,
  name: string | undefined,
  binding: () => Binding = () => 'other',
) => {
  if (name !== undefined) scope.names.set(name, binding)
}

/** `require('textile')`, with `require` the global one. */
const requiresTextile = (scope: Scope, node: unknown) =>
  isNode(node) &&
  node.type === 'CallExpression' &&
  identifier(node.callee) === 'require' &&
  lookup(scope, 'require') === undefined &&
  text(nodeList(node.arguments)[0]) === 'textile'

/** `<object>.schedule`, or `<object>['schedule']`. */
const scheduleOf = (node: unknown) =>
  isNode(node) &&
  node.type === 'MemberExpression' &&
  nameOf(node.property, node.computed) === 'schedule'
    ? (node.object as Node)
    : undefined

/** Whether `callee` is certainly Textile's `schedule` where it is called. */
const isSchedule = (scope: Scope, callee: Node) => {
  const name = identifier(callee)
  if (name !== undefined) return lookup(scope, name) === 'schedule'
  const object = scheduleOf(callee)
  const module = identifier(object)
  if (module !== undefined) return lookup(scope, module) === 'namespace'
  return requiresTextile(scope, object)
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
 * Declare what `<id> = <init>` binds. Only a `const` outside an export statement binds anything
 * but `other`: a function, or Textile's `schedule`.
 */
const declareVariable = (scope: Scope, { id, init }: Node, certain: boolean) => {
  for (const name of patternNames(id)) declare(scope, name)
  if (!certain) return
  const target = id as Node
  if (target.type === 'Identifier') {
    const binding = (): Binding => {
      if (isNode(init) && FUNCTIONS.has(init.type)) return 'function'
      return requiresTextile(scope, scheduleOf(init)) ? 'schedule' : 'other'
    }
    return declare(scope, String(target.name), binding)
  }
  for (const property of target.type === 'ObjectPattern' ? nodeList(target.properties) : []) {
    if (property.type !== 'Property' || nameOf(property.key, property.computed) !== 'schedule')
      continue
    declare(scope, identifier(property.value), () =>
      requiresTextile(scope, init) ? 'schedule' : 'other',
    )
  }
}

/** What an import specifier binds: Textile's `schedule`, its namespace, or anything else. */
const importedBinding = (declaration: Node, specifier: Node): Binding => {
  if (text(declaration.source) !== 'textile') return 'other'
  if (specifier.type === 'ImportNamespaceSpecifier') return 'namespace'
  if (specifier.type !== 'ImportSpecifier') return 'other'
  return nameOf(specifier.imported, false) === 'schedule' ? 'schedule' : 'other'
}

/** Declare one statement's own bindings in `scope`, unless they are `var`s. */
const declareStatement = (scope: Scope, statement: Node) => {
  const exported =
    statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
  const declared = exported ? (statement.declaration as Node | null) : statement
  if (declared?.type === 'VariableDeclaration' && declared.kind !== 'var') {
    const certain = declared.kind === 'const' && !exported
    for (const declarator of nodeList(declared.declarations)) {
      declareVariable(scope, declarator, certain)
    }
  } else if (declared?.type === 'FunctionDeclaration') {
    declare(scope, identifier(declared.id), () => (exported ? 'other' : 'function'))
  } else if (declared?.type === 'ClassDeclaration') {
    declare(scope, identifier(declared.id))
  } else if (declared?.type === 'ImportDeclaration') {
    for (const specifier of nodeList(declared.specifiers)) {
      const binding = importedBinding(declared, specifier)
      declare(scope, identifier(specifier.local), () => binding)
    }
  }
}

/** A scope inside `parent` with `statements`' own bindings, and a function's `var`s with `vars`. */
const scopeOf = (
  parent: Scope | undefined,
  statements: ReadonlyArray<Node>,
  { vars = false, params = [] as ReadonlyArray<unknown> } = {},
): Scope => {
  const scope: Scope = { parent, names: new Map() }
  for (const param of params) for (const name of patternNames(param)) declare(scope, name)
  // Hoisted to the function, past blocks, but not into nested functions.
  for (const stack = vars ? [...statements] : []; stack.length > 0; ) {
    const node = stack.pop()
    if (node === undefined || FUNCTIONS.has(node.type)) continue
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const declarator of nodeList(node.declarations)) {
        declareVariable(scope, declarator, false)
      }
    }
    stack.push(...children(node))
  }
  for (const statement of statements) declareStatement(scope, statement)
  return scope
}

/** The scope `node`'s children run in, inside `parent`, and the children to walk. */
const enter = (node: Node, parent: Scope): { scope: Scope; children: ReadonlyArray<Node> } => {
  if (FUNCTIONS.has(node.type)) {
    const params = nodeList(node.params)
    const body = node.body as Node
    const statements = body.type === 'BlockStatement' ? nodeList(body.body) : []
    const scope = scopeOf(parent, statements, { vars: true, params })
    // A function expression's own name is its own; a declaration's is its scope's.
    if (node.type === 'FunctionExpression') declare(scope, identifier(node.id))
    return {
      scope,
      children: [...params, ...(body.type === 'BlockStatement' ? statements : [body])],
    }
  }
  if (node.type === 'BlockStatement' || node.type === 'StaticBlock') {
    return { scope: scopeOf(parent, nodeList(node.body)), children: children(node) }
  }
  if (node.type === 'SwitchStatement') {
    const cases = nodeList(node.cases).flatMap(({ consequent }) => nodeList(consequent))
    return { scope: scopeOf(parent, cases), children: children(node) }
  }
  if (node.type === 'CatchClause') {
    return { scope: scopeOf(parent, [], { params: [node.param] }), children: children(node) }
  }
  if (/^For(In|Of)?Statement$/.test(node.type)) {
    const head = (node.type === 'ForStatement' ? node.init : node.left) as Node | null
    const declared = head?.type === 'VariableDeclaration' ? [head] : []
    return { scope: scopeOf(parent, declared), children: children(node) }
  }
  return { scope: parent, children: children(node) }
}

/**
 * Every call certainly of Textile's `schedule` in `program`, with the scope it is made in. Each
 * callee resolves to its binding in its own scope, so a function's own `schedule`, such as a
 * parameter or a reassigned alias, is never taken for Textile's. Walked without recursion, as
 * `nodes` is.
 */
const scheduleCalls = (program: Node) => {
  const calls: Array<{ readonly call: Node; readonly scope: Scope }> = []
  const statements = nodeList(program.body)
  const top = scopeOf(undefined, statements, { vars: true })
  const stack: Array<readonly [Node, Scope]> = statements.map((node) => [node, top] as const)
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, scope] = next
    if (node.type === 'CallExpression' && isSchedule(scope, node.callee as Node)) {
      calls.push({ call: node, scope })
    }
    const inner = enter(node, scope)
    for (const child of inner.children) stack.push([child, inner.scope])
  }
  return calls
}

/** How a handler that isn't an export reads in an error: its name, or its code, cut short. */
const HANDLER_SHOWN_CHARS = 40

/**
 * The handlers passed to Textile's `schedule()` that certainly aren't exports, as the source names
 * them: a function written in the call, or a function a `function` declaration or `const` binds
 * whose name the module uses nowhere else, so no export can hold it. Only calls whose callee is
 * certainly Textile's `schedule` are read (`scheduleCalls`), so nothing valid is refused; any other
 * call, such as one through a `let` alias, is left to `schedule()`, which refuses a handler that
 * isn't an export as it is called. Source that doesn't compile, or that the parser can't read,
 * yields nothing here.
 */
export const unexportedHandlers = async (
  source: string,
  { transform }: Pick<Esbuild, 'transform'>,
): Promise<ReadonlyArray<string>> => {
  // No module format, so imports, exports, and `require` stay as written.
  const compiled = await transform(source, {
    loader: 'ts',
    target: 'es2023',
    logLevel: 'silent',
  }).catch(() => undefined)
  const program = compiled === undefined ? undefined : syntaxOf(compiled.code, 'module')
  if (compiled === undefined || program === undefined) return []
  const calls = scheduleCalls(program).flatMap(({ call, scope }) => {
    const [, handler] = nodeList(call.arguments)
    return handler === undefined ? [] : [{ handler, scope }]
  })
  /** How often each name appears anywhere, declarations, shadows, and property keys included. */
  const mentions = new Map<string, number>()
  for (const node of nodes(program)) {
    const name = identifier(node)
    if (name !== undefined) mentions.set(name, (mentions.get(name) ?? 0) + 1)
  }
  /** How often each name is passed as a handler to those calls. */
  const passed = new Map<string, number>()
  for (const { handler } of calls) {
    const name = identifier(handler)
    if (name !== undefined) passed.set(name, (passed.get(name) ?? 0) + 1)
  }
  const handlers = new Set<string>()
  for (const { handler, scope } of calls) {
    const name = identifier(handler)
    if (name !== undefined) {
      // Named only where it is declared and passed to schedule(): nothing exports it.
      const unmentioned = (mentions.get(name) ?? 0) === (passed.get(name) ?? 0) + 1
      if (lookup(scope, name) === 'function' && unmentioned) handlers.add(name)
      continue
    }
    if (!LITERAL_HANDLERS.has(handler.type)) continue
    const code = compiled.code
      .slice(Number(handler.start), Number(handler.end))
      .replace(/\s+/g, ' ')
    handlers.add(
      code.length > HANDLER_SHOWN_CHARS ? `${code.slice(0, HANDLER_SHOWN_CHARS)}…` : code,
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
