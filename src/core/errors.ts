/** Only deliberately public messages can cross the MCP/CLI boundary. */
export class Problem extends Error {
  constructor(
    message: string,
    readonly field?: string,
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
export function fail(message: string, field?: string): never {
  throw new Problem(message, field);
}
export function requireThat(ok: unknown, message: string, field?: string): asserts ok {
  if (!ok) fail(message, field);
}
export const MiB = 1024 * 1024;
export const IMAGE_LIMIT = 24 * MiB;
export const MAX_JSON = 96 * MiB;
export const VERSION = '0.2.0';
export const SERVICE = 'media-api-mcp-ts';
