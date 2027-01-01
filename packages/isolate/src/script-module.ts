/** One module in an isolate's workerd config. */
export interface ScriptModule {
  readonly name: string
  readonly type: 'esModule' | 'commonJsModule'
  readonly source: string
}

/**
 * The date user Workers run at, on Cloudflare and under `textile dev`. The runtime is tested in the
 * workerd that the pinned wrangler bundles, so it is not later than that.
 */
export const USER_WORKER_COMPATIBILITY_DATE = '2026-10-01'
/** The runtime's entry imports `node:util`, and discord.js Node's built-ins. */
export const USER_WORKER_COMPATIBILITY_FLAGS = ['nodejs_compat']

/** A first line for a shell, which only a file can start with. */
const HASHBANG = /^#!.*/

/**
 * The module an isolate runs agent code from. It exports `script`, compiled CommonJS, as a function
 * that evaluates it with its own `module` and `exports`, which entry.js calls once per run: an
 * isolate that serves many runs loads a module only once, so a run would find what the last one
 * left in its variables and Clients. The parentheses have V8 compile the function as it loads.
 */
export const scriptModule = (script: string): ScriptModule => ({
  name: 'script.js',
  type: 'commonJsModule',
  source: `module.exports = (function (module, exports) {${script.replace(HASHBANG, '')}\n})`,
})
