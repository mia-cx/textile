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
