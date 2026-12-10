/** Wrangler compiles an imported `.wasm` file into a module at deploy. */
declare module '*.wasm' {
  const module: WebAssembly.Module
  export default module
}
