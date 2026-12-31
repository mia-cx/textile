import { parse } from 'acorn'
import type { Esbuild } from './bundle.ts'

const COLLECTOR_ISSUE =
  'source: collectors and awaitMessages wait for later events, but each event runs in a fresh isolate, so they never fire. Handle the later event in its own listener.'

/** The discord.js methods that collect later events. */
const COLLECTOR_METHODS = new Set([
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
 * `source` compiled to JavaScript and its syntax tree, or undefined when it does not compile or
 * the parser can't read it, like deep nesting; bundling decides whether such source publishes.
 */
const compile = async (source: string, { transform }: Pick<Esbuild, 'transform'>) => {
  try {
    // No module format, so imports, exports, and `require` stay as written.
    const { code } = await transform(source, {
      loader: 'ts',
      // The bundle's target, which lowers syntax acorn can't read yet, such as decorators.
      target: 'es2023',
      logLevel: 'silent',
    })
    const program = parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      // CommonJS allows a top-level return.
      allowReturnOutsideFunction: true,
    }) as unknown as Node
    return { code, program }
  } catch {
    return undefined
  }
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

/**
 * What an expression certainly is of discord.js: the `module` or its `Client` class, `Events` enum,
 * or a `collector` class, a `client`, a `manager` of channels or messages, its `cache`, or a
 * `structure`, such as a message, channel, or interaction.
 */
type Discord =
  | 'module'
  | 'Client'
  | 'Events'
  | 'collector'
  | 'client'
  | 'guild'
  | 'manager'
  | 'cache'
  | 'structure'

/**
 * Where a name that is never reassigned comes from: something of discord.js, or the expression it
 * is set to, or a property, `key`, of either.
 */
interface Origin {
  readonly of: Discord | Node
  readonly key?: string
}

/** The names one function, block, or the module declares, inside its enclosing scope. */
interface Scope {
  readonly parent: Scope | undefined
  /** Each name's binding, read when used, since a later declaration can shadow `require`. */
  readonly names: Map<string, () => Binding>
  /** Where those of its names with a known origin come from. */
  readonly origins: Map<string, Origin>
}

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
/** A handler written in the call itself, which no export can be. */
const LITERAL_HANDLERS = new Set([
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ClassExpression',
])

/** The scope that declares `name` where `scope` reads it. */
const declaring = (scope: Scope, name: string) => {
  let at: Scope | undefined = scope
  while (at !== undefined && !at.names.has(name)) at = at.parent
  return at
}

const lookup = (scope: Scope, name: string): Binding | undefined =>
  declaring(scope, name)?.names.get(name)?.()

const declare = (
  scope: Scope,
  name: string | undefined,
  binding: () => Binding = () => 'other',
) => {
  if (name === undefined) return
  scope.names.set(name, binding)
  scope.origins.delete(name)
}

/** Record that the names `pattern` declares come from `of`, or from a property they take from it. */
const declareOrigins = (scope: Scope, pattern: Node, of: Origin['of']) => {
  const name = identifier(pattern)
  if (name !== undefined) scope.origins.set(name, { of })
  for (const property of pattern.type === 'ObjectPattern' ? nodeList(pattern.properties) : []) {
    const local = identifier(property.value)
    const key = nameOf(property.key, property.computed)
    if (local !== undefined && key !== undefined) scope.origins.set(local, { of, key })
  }
}

/** `require('<module>')`, with `require` the global one. */
const requires = (scope: Scope, node: unknown, module: string) =>
  isNode(node) &&
  node.type === 'CallExpression' &&
  identifier(node.callee) === 'require' &&
  lookup(scope, 'require') === undefined &&
  text(nodeList(node.arguments)[0]) === module
const requiresTextile = (scope: Scope, node: unknown) => requires(scope, node, 'textile')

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
      if (declared.kind === 'const' && isNode(declarator.init)) {
        declareOrigins(scope, declarator.id as Node, declarator.init)
      }
    }
  } else if (declared?.type === 'FunctionDeclaration') {
    declare(scope, identifier(declared.id), () => (exported ? 'other' : 'function'))
  } else if (declared?.type === 'ClassDeclaration') {
    declare(scope, identifier(declared.id))
  } else if (declared?.type === 'ImportDeclaration') {
    for (const specifier of nodeList(declared.specifiers)) {
      const binding = importedBinding(declared, specifier)
      const local = identifier(specifier.local)
      declare(scope, local, () => binding)
      if (local === undefined || text(declared.source) !== 'discord.js') continue
      // The default import and the namespace are the module itself.
      const key = nameOf(specifier.imported, false)
      scope.origins.set(local, { of: 'module', ...(key !== undefined && { key }) })
    }
  }
}

/**
 * A scope inside `parent` with `statements`' own bindings, and a function's `var`s with `vars`.
 * With `listens`, its `params` are what discord.js hands a listener.
 */
const scopeOf = (
  parent: Scope | undefined,
  statements: ReadonlyArray<Node>,
  { vars = false, params = [] as ReadonlyArray<Node>, listens = false } = {},
): Scope => {
  const scope: Scope = { parent, names: new Map(), origins: new Map() }
  for (const param of params) {
    for (const name of patternNames(param)) declare(scope, name)
    if (listens) declareOrigins(scope, param, 'structure')
  }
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

/**
 * The scope `node`'s children run in, inside `parent`, and the children to walk. `listeners` are
 * the functions discord.js calls with an event.
 */
const enter = (
  node: Node,
  parent: Scope,
  listeners: ReadonlySet<Node>,
): { scope: Scope; children: ReadonlyArray<Node> } => {
  if (FUNCTIONS.has(node.type)) {
    const params = nodeList(node.params)
    const body = node.body as Node
    const statements = body.type === 'BlockStatement' ? nodeList(body.body) : []
    const listens = listeners.has(node)
    const scope = scopeOf(parent, statements, { vars: true, params, listens })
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
    const params = nodeList([node.param])
    return { scope: scopeOf(parent, [], { params }), children: children(node) }
  }
  if (/^For(In|Of)?Statement$/.test(node.type)) {
    const head = (node.type === 'ForStatement' ? node.init : node.left) as Node | null
    const declared = head?.type === 'VariableDeclaration' ? [head] : []
    return { scope: scopeOf(parent, declared), children: children(node) }
  }
  return { scope: parent, children: children(node) }
}

/**
 * Every node of `program` with the scope it is in, each before its children, without recursion, as
 * `nodes` is. A function in `listeners` by the time the walk goes on is entered as one.
 */
function* scopedNodes(program: Node, listeners: ReadonlySet<Node> = new Set()) {
  const statements = nodeList(program.body)
  const top = scopeOf(undefined, statements, { vars: true })
  const stack: Array<readonly [Node, Scope]> = statements.map((node) => [node, top] as const)
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    yield next
    const [node, scope] = next
    const inner = enter(node, scope, listeners)
    for (const child of inner.children) stack.push([child, inner.scope])
  }
}

/** What each part of discord.js gives by a property or a method's result; `new` constructs it. */
const DISCORD: Readonly<Record<Discord, ReadonlyMap<string, Discord>>> = {
  module: new Map([
    ['default', 'module'],
    ['Client', 'Client'],
    ['Events', 'Events'],
    ['MessageCollector', 'collector'],
    ['ReactionCollector', 'collector'],
    ['InteractionCollector', 'collector'],
  ]),
  Client: new Map([['new', 'client']]),
  Events: new Map(),
  collector: new Map(),
  client: new Map([
    ['channels', 'manager'],
    ['on', 'client'],
    ['once', 'client'],
  ]),
  guild: new Map([['channels', 'manager']]),
  manager: new Map([
    ['cache', 'cache'],
    ['fetch', 'structure'],
  ]),
  cache: new Map([['get', 'structure']]),
  structure: new Map([
    ['client', 'client'],
    ['guild', 'guild'],
    ['messages', 'manager'],
    ...[
      ...['channel', 'message', 'send', 'reply', 'fetch', 'edit'],
      ...['followUp', 'editReply', 'fetchReply', 'deferReply', 'update', 'deferUpdate'],
    ].map((name) => [name, 'structure'] as const),
  ]),
}

/** The events whose listeners get messages, channels, interactions, or reactions. */
const COLLECTABLE_EVENTS = new Set([
  'messageCreate',
  'messageUpdate',
  'messageDelete',
  'messageReactionAdd',
  'messageReactionRemove',
  'interactionCreate',
  'channelCreate',
  'threadCreate',
])

/** The most properties, calls, and names one expression is followed through to its origin. */
const MAX_STEPS = 100

/**
 * What `node` certainly is of discord.js where `scope` reads it, followed back through the names,
 * properties, and calls it is made of, or undefined. A property discord.js doesn't have, such as
 * one the workflow sets on its client, leads nowhere.
 */
const discordOf = (scope: Scope, node: Node): Discord | undefined => {
  /** The properties read on the way, the last one first. */
  const path: string[] = []
  const from = (origin: Discord) =>
    path.reduceRight<Discord | undefined>(
      (at, key) => (at === undefined ? undefined : DISCORD[at].get(key)),
      origin,
    )
  let at = scope
  let next = node
  for (let step = 0; step < MAX_STEPS; step += 1) {
    if (requires(at, next, 'discord.js')) return from('module')
    const name = identifier(next)
    if (name !== undefined) {
      const declared = declaring(at, name)
      const origin = declared?.origins.get(name)
      if (declared === undefined || origin === undefined) return undefined
      if (origin.key !== undefined) path.push(origin.key)
      if (!isNode(origin.of)) return from(origin.of)
      at = declared
      next = origin.of
    } else if (next.type === 'MemberExpression') {
      const key = nameOf(next.property, next.computed)
      if (key === undefined) return undefined
      path.push(key)
      next = next.object as Node
    } else if (next.type === 'NewExpression') {
      path.push('new')
      next = next.callee as Node
    } else if (next.type === 'CallExpression') next = next.callee as Node
    else if (next.type === 'AwaitExpression') next = next.argument as Node
    else if (next.type === 'ChainExpression') next = next.expression as Node
    else return undefined
  }
  return undefined
}

/** The names `program` assigns to anywhere, besides where it declares them. */
const assignedNames = (program: Node) => {
  const names = new Set<string>()
  for (const node of nodes(program)) {
    const target = node.type === 'AssignmentExpression' || /^For(In|Of)/.test(node.type)
    for (const name of target ? patternNames(node.left) : []) names.add(name)
  }
  return names
}

/** The event `node` names, as `'messageCreate'` or `Events.MessageCreate`. */
const eventOf = (scope: Scope, node: Node) => {
  if (node.type !== 'MemberExpression') return text(node)
  const name = nameOf(node.property, node.computed)
  if (name === undefined || discordOf(scope, node.object as Node) !== 'Events') return undefined
  return `${name.charAt(0).toLowerCase()}${name.slice(1)}`
}

/** The function `call` adds to a discord.js client to hear one of `COLLECTABLE_EVENTS`, if any. */
const listenerOf = (scope: Scope, call: Node, method: string | undefined, object: Node) => {
  if (method !== 'on' && method !== 'once') return undefined
  const [event, listener] = nodeList(call.arguments)
  if (event === undefined || listener === undefined || !FUNCTIONS.has(listener.type))
    return undefined
  if (!COLLECTABLE_EVENTS.has(eventOf(scope, event) ?? '')) return undefined
  return discordOf(scope, object) === 'client' ? listener : undefined
}

/**
 * What in a workflow's own source can't work when each event runs in a fresh isolate: discord.js's
 * collectors and `awaitMessages`. Only a call certainly of discord.js counts: a collector class
 * from its module, or a method of what its client hands a listener or fetches, so a workflow's own
 * `archive.awaitMessages()` publishes. Code that hides where the object comes from, such as passing
 * it to another function, or a dependency that makes the call, gets past. Source that does not
 * compile, or that the parser can't read, yields nothing here.
 */
export const unsupportedUses = async (
  source: string,
  esbuild: Pick<Esbuild, 'transform'>,
): Promise<ReadonlyArray<string>> => {
  const compiled = await compile(source, esbuild)
  if (compiled === undefined) return []
  const assigned = assignedNames(compiled.program)
  const listeners = new Set<Node>()
  for (const [node, scope] of scopedNodes(compiled.program, listeners)) {
    if (node.type === 'NewExpression' && discordOf(scope, node.callee as Node) === 'collector') {
      return [COLLECTOR_ISSUE]
    }
    const callee = node.type === 'CallExpression' ? (node.callee as Node) : undefined
    if (callee?.type !== 'MemberExpression') continue
    const object = callee.object as Node
    const method = nameOf(callee.property, callee.computed)
    if (COLLECTOR_METHODS.has(method ?? '') && discordOf(scope, object) === 'structure') {
      return [COLLECTOR_ISSUE]
    }
    const listener = listenerOf(scope, node, method, object)
    const params = nodeList(listener?.params).flatMap(patternNames)
    if (listener !== undefined && !params.some((name) => assigned.has(name))) {
      listeners.add(listener)
    }
  }
  return []
}

/**
 * Every call certainly of Textile's `schedule` in `program`, with the scope it is made in. Each
 * callee resolves to its binding in its own scope, so a function's own `schedule`, such as a
 * parameter or a reassigned alias, is never taken for Textile's.
 */
const scheduleCalls = (program: Node) =>
  [...scopedNodes(program)].flatMap(([node, scope]) =>
    node.type === 'CallExpression' && isSchedule(scope, node.callee as Node)
      ? [{ call: node, scope }]
      : [],
  )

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
  esbuild: Pick<Esbuild, 'transform'>,
): Promise<ReadonlyArray<string>> => {
  const compiled = await compile(source, esbuild)
  if (compiled === undefined) return []
  const { code: compiledCode, program } = compiled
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
    const code = compiledCode.slice(Number(handler.start), Number(handler.end)).replace(/\s+/g, ' ')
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
  const compiled = await compile(source, esbuild)
  if (compiled === undefined) return []
  const ids = new Set<string>()
  for (const node of nodes(compiled.program)) {
    for (const [id] of (literalText(node) ?? '').matchAll(SNOWFLAKE)) ids.add(id)
  }
  return [...ids]
}
