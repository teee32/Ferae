/** Local runtime failure. Never send compiler details or credential material to the server. */
export class WasmUnavailableError extends Error {
  readonly code = 'WASM_UNAVAILABLE';
  constructor() {
    super("无法运行 WebAssembly。请检查浏览器支持，以及页面和 hash-worker.js 响应的 CSP 是否允许 script-src 'wasm-unsafe-eval'。");
    this.name = 'WasmUnavailableError';
  }
}

export function explainWasmFailure(error: unknown): never {
  if (typeof WebAssembly === 'undefined' || error instanceof WebAssembly.CompileError) throw new WasmUnavailableError();
  throw error;
}
