import { Worker } from 'node:worker_threads';
import { MiB } from './errors.js';

/** Avoid tying up concurrent MCP calls during large Base64 conversions. */
async function offload(parse: boolean, value: unknown) {
  const name = import.meta.url.endsWith('.ts') ? './json-worker.ts' : './json-worker.js';
  return new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(new URL(name, import.meta.url), { workerData: { parse, value } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error('Worker exited'));
    });
  });
}
export async function parseJson(data: Buffer) {
  return data.length >= MiB ? offload(true, data) : (JSON.parse(data.toString('utf8')) as unknown);
}
export async function encodeJson(data: unknown, large: boolean) {
  return large
    ? Buffer.from((await offload(false, data)) as Uint8Array)
    : Buffer.from(JSON.stringify(data));
}
