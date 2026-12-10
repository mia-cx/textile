/**
 * Code or dependencies that did not build, with what to change as `issues`, such as esbuild's
 * messages as `file:line: text` lines. Every one is the agent's to fix.
 */
export class ScriptBuildError extends Error {
  constructor(
    readonly issues: ReadonlyArray<string>,
    message = 'The script did not build.',
  ) {
    super(message)
    this.name = 'ScriptBuildError'
  }
}
