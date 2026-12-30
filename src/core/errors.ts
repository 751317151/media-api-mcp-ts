export { IMAGE_LIMIT, MAX_JSON, MiB, SERVICE, VERSION } from './limits.js';

// 由控制台在启动时注入翻译函数，避免本模块被浏览器端引用时连带加载 Node 的 AsyncLocalStorage。
let translator: (message: string) => string = (message) => message;
export function setTranslator(fn: (message: string) => string) {
  translator = fn;
}

/** Only deliberately public messages can cross the MCP/CLI boundary. */
export class Problem extends Error {
  constructor(
    message: string,
    readonly field?: string,
    readonly code?: string,
  ) {
    super(message);
  }
}
export function safeError(error: unknown): string {
  if (error instanceof Problem) return error.message;
  if (error instanceof Error && error.name === 'TimeoutError') return 'Total time limit reached.';
  if (error instanceof Error && error.name === 'AbortError') return 'Operation cancelled.';
  return 'Operation failed. Check local permissions, network and provider history.';
}
export function fail(message: string, field?: string, code?: string): never {
  throw new Problem(translator(message), field, code);
}
export function requireThat(ok: unknown, message: string, field?: string): asserts ok {
  if (!ok) fail(message, field);
}
