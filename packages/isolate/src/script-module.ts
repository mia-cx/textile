/** One module in an isolate's workerd config. */
export interface ScriptModule {
  readonly name: string
  readonly type: 'esModule' | 'commonJsModule'
  readonly source: string
}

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
