import { lookup } from 'node:dns/promises';
import { type FileHandle, open } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import ipaddr from 'ipaddr.js';
import type { Prepared } from '../providers/adapter.js';
import type { Medium } from './config.js';
import { fail, MAX_JSON, Problem, requireThat } from './errors.js';
import { parseJson } from './json.js';
import type { Trace } from './trace.js';
import { discard, temporary } from './workspace.js';

export interface Wire {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: AsyncIterable<Buffer>;
  close: () => void;
}
export interface Network {
  resolve: (host: string) => Promise<string[]>;
  request: (
    url: URL,
    address: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ) => Promise<Wire>;
}
function wire(url: URL, options: https.RequestOptions, signal: AbortSignal, body?: Buffer, idle = 600000) {
  signal.throwIfAborted();
  return new Promise<Wire>((resolve, reject) => {
    const protocol = url.protocol === 'https:' ? https : http;
    const req = protocol.request(url, { ...options, signal }, (res) => {
      clearTimeout(connect);
      // IncomingMessage.end fires only after consumption. Release unused responses explicitly.
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: res,
        close: () => {
          if (!res.complete || !res.readableEnded) res.destroy();
        },
      });
    });
    const connect = setTimeout(() => req.destroy(new Error('Connect timeout')), 15000);
    req.once('socket', (socket) => {
      if (!socket.connecting) clearTimeout(connect);
      else
        socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => clearTimeout(connect));
    });
    req.setTimeout(idle, () => req.destroy(new Error('Idle timeout')));
    req.once('error', (e) => {
      clearTimeout(connect);
      reject(e);
    });
    req.end(body);
  });
}
export function publicAddress(value: string) {
  if (!ipaddr.isValid(value)) return false;
  const address = ipaddr.parse(value);
  if (address.range() !== 'unicast') return false;
  return address.kind() === 'ipv4' || (address.toByteArray()[0] ?? 0) >> 5 === 1;
}
// A long Retry-After is a reason to stop. Never shorten a provider's requested wait.
class TemporaryHttpError extends Problem {
  constructor(
    message: string,
    readonly wait: number,
  ) {
    super(message);
  }
}
type RetryNotice = (until: number) => void;
function retryDelayMs(response: Wire, now: number) {
  const retry = response.headers['retry-after']?.trim();
  if (!retry) return 0;
  const wait = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now;
  // Bound extreme values beyond the maximum seven-day receipt lifetime.
  return Math.max(0, Math.min(wait, 8 * 86400000));
}
function checkHttp(response: Wire, source: string, onRetryAfter?: RetryNotice) {
  const { status } = response;
  if (status >= 200 && status < 300) return;
  const message = `${source} returned HTTP ${status}.`;
  if ([408, 429, 500, 502, 503, 504, 524].includes(status)) {
    const now = Date.now();
    const wait = retryDelayMs(response, now);
    // Persist before sleeping so a disconnect or process exit cannot shorten the wait.
    if (wait > 0) onRetryAfter?.(now + wait);
    if (!Number.isNaN(wait)) throw new TemporaryHttpError(message, wait);
  }
  fail(message);
}
function retryDelay(attempt: number, error: unknown) {
  return Math.max(150 * 2 ** attempt, error instanceof TemporaryHttpError ? error.wait : 0);
}
function transient(error: unknown) {
  return (
    (error instanceof TemporaryHttpError && error.wait <= 5000) ||
    (error instanceof Error &&
      ['ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      ))
  );
}
const publicNetwork: Network = {
  async resolve(host) {
    return (await lookup(host, { all: true })).map((obj) => obj.address);
  },
  async request(url, address, headers, signal) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return wire(
      url,
      {
        method: 'GET',
        agent: false,
        hostname: address,
        headers: { ...headers, Host: url.host },
        servername: isIP(host) ? '' : host,
      },
      signal,
      undefined,
      15000,
    );
  },
};
function declared(response: Wire, max: number) {
  const enc = response.headers['content-encoding'];
  requireThat(!enc || enc.toLowerCase() === 'identity', 'Expected identity content encoding.');
  const length = response.headers['content-length'];
  if (length === undefined) return;
  requireThat(
    /^\d{1,12}$/.test(length) && Number(length) <= max,
    'Response length exceeds the limit or is invalid.',
  );
  return Number(length);
}
async function writeAll(file: FileHandle, chunk: Buffer, pos: number) {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, pos + offset);
    requireThat(bytesWritten > 0, 'Disk write interrupted.');
    offset += bytesWritten;
  }
}
/** Only provider calls enter this pool. A paid POST is never repeated or redirected. */
export interface ProviderRequest {
  url: string;
  method: 'GET' | 'POST' | 'DELETE';
  headers: Record<string, string>;
  body?: Prepared;
  kind: Medium;
  out: string;
  limit: number;
  cancel?: boolean;
  content?: boolean;
  onRetryAfter?: RetryNotice;
  onDispatch?: () => void;
}
export interface ResponseData {
  retryAt?: number;
  httpStatus?: number;
  file?: string;
  json?: unknown;
}
export class ProviderClient {
  private readonly plain = new http.Agent({ keepAlive: true, maxSockets: 1 });
  private readonly secure = new https.Agent({ keepAlive: true, maxSockets: 1 });
  private readonly trace: Trace;
  private readonly signal: AbortSignal;
  constructor(trace: Trace, signal: AbortSignal) {
    this.trace = trace;
    this.signal = signal;
  }
  close() {
    this.plain.destroy();
    this.secure.destroy();
  }
  async call(req: ProviderRequest): Promise<ResponseData> {
    if (req.method !== 'GET' || req.cancel || req.body) return this.attempt(req);
    for (let retry = 0; ; retry++) {
      try {
        return await this.attempt(req);
      } catch (error) {
        this.signal.throwIfAborted();
        if (retry >= 2 || !transient(error)) throw error;
        const wait = retryDelay(retry, error);
        this.trace.mark(`GET retry ${retry + 1} after ${wait} ms`);
        await delay(wait, undefined, { signal: this.signal });
      }
    }
  }
  private async attempt(req: ProviderRequest): Promise<ResponseData> {
    const { trace, signal } = this;
    const url = new URL(req.url);
    const agent = url.protocol === 'https:' ? this.secure : this.plain;
    const headers: Record<string, string> = {
      ...req.headers,
      Accept: `application/json, ${req.kind}/*, application/octet-stream`,
      'Accept-Encoding': 'identity',
    };
    if (req.body) {
      headers['Content-Type'] = req.body.contentType;
      headers['Content-Length'] = String(req.body.body.length);
    }
    trace.count = 0;
    signal.throwIfAborted();
    trace.mark(`${req.method} waiting for response headers`);
    if (req.method === 'POST' && !req.cancel) {
      req.onDispatch?.();
      trace.submitted = true;
    }
    const res = await wire(url, { method: req.method, agent, headers }, signal, req.body?.body);
    try {
      trace.mark(`${req.method} HTTP ${res.status} reading response`);
      const onRetryAfter = req.method === 'GET' || req.cancel ? req.onRetryAfter : undefined;
      checkHttp(res, 'Provider', onRetryAfter);
      const now = Date.now();
      const wait = retryDelayMs(res, now);
      const retryAt = wait > 0 ? now + wait : undefined;
      // The body may be truncated or the client may disconnect before it can be parsed.
      if (retryAt) onRetryAfter?.(retryAt);
      const meta: ResponseData = {};
      if (req.cancel || req.content) meta.httpStatus = res.status;
      if (retryAt) meta.retryAt = retryAt;
      if (res.status === 204 || ((req.cancel || req.content) && res.status === 202))
        return { ...meta, json: {} };
      const mime = res.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
      const binary = mime?.startsWith(`${req.kind}/`) || mime === 'application/octet-stream';
      if (req.cancel && binary) return meta;
      const maximum = binary ? req.limit : MAX_JSON;
      const length = declared(res, maximum);
      const path = binary ? await temporary(req.out) : undefined;
      const chunks: Buffer[] = [];
      try {
        const file = path ? await open(path, 'r+') : undefined;
        try {
          for await (const chunk of res.body) {
            signal.throwIfAborted();
            requireThat(chunk.length + trace.count <= maximum, 'Provider response too large.');
            if (file) await writeAll(file, chunk, trace.count);
            else chunks.push(chunk);
            trace.count += chunk.length;
          }
        } finally {
          await file?.close();
        }
        requireThat(length === undefined || trace.count === length, 'Incomplete provider response.');
        if (path) return { file: path };
        if (req.cancel && !trace.count) return meta;
        trace.mark('Decode provider JSON');
        let json: unknown;
        try {
          json = await parseJson(Buffer.concat(chunks));
        } catch {
          fail('Invalid JSON. Check response mapping and media content type.');
        }
        requireThat(json && typeof json === 'object', 'Expected a JSON object, array or media response.');
        return { ...meta, json };
      } catch (e) {
        await discard(path);
        if (retryAt && transient(e))
          throw new TemporaryHttpError('Provider response interrupted.', Math.max(0, retryAt - Date.now()));
        throw e;
      }
    } finally {
      res.close();
    }
  }
}

class Partial {
  count = 0;
  size?: number;
  tag?: string;
  headers() {
    const headers: Record<string, string> = {
      Accept: 'image/*, audio/*, video/*, application/octet-stream',
      'Accept-Encoding': 'identity',
    };
    if (this.count && this.size !== undefined) {
      headers.Range = `bytes=${Math.max(0, this.count - 128)}-`;
      if (this.tag) headers['If-Range'] = this.tag;
    }
    return headers;
  }
  async reset(file: FileHandle) {
    await file.truncate(0);
    this.count = 0;
    this.tag = undefined;
    this.size = undefined;
  }
  async consume(res: Wire, file: FileHandle, max: number, trace: Trace, signal: AbortSignal) {
    const expected = declared(res, max);
    const etag = res.headers.etag;
    const tag = etag && !etag.startsWith('W/') ? etag : res.headers['last-modified'];
    let cursor = 0;
    let end: number | undefined;
    if (res.status === 206) {
      const match = /^bytes (\d{1,12})-(\d{1,12})\/(\d{1,12})$/.exec(res.headers['content-range'] ?? '');
      requireThat(this.count > 0 && match, 'Invalid range metadata.');
      cursor = Number(match[1]);
      end = Number(match[2]);
      const total = Number(match[3]);
      requireThat(
        total === this.size &&
          cursor === Math.max(0, this.count - 128) &&
          end >= this.count &&
          end < total &&
          (expected === undefined || expected === end - cursor + 1) &&
          (!tag || !this.tag || tag === this.tag),
        'Mismatched Content-Range or file version.',
      );
    } else {
      requireThat(res.status === 200, `Download returned HTTP ${res.status}.`);
      await this.reset(file);
      this.size = expected;
      this.tag = tag;
    }
    trace.mark(`GET HTTP ${res.status} receiving media`);
    for await (const chunk of res.body) {
      signal.throwIfAborted();
      requireThat(
        cursor + chunk.length <= (this.size ?? max) &&
          (end === undefined || cursor + chunk.length <= end + 1),
        'File exceeded size limit or declared length.',
      );
      const overlap = Math.min(chunk.length, this.count - cursor);
      if (overlap > 0) {
        const prev = Buffer.alloc(overlap);
        const { bytesRead } = await file.read(prev, 0, overlap, cursor);
        requireThat(
          bytesRead === overlap && prev.equals(chunk.subarray(0, overlap)),
          'Overlapping bytes differ between requests.',
        );
      }
      await writeAll(file, chunk.subarray(overlap), cursor + overlap);
      cursor += chunk.length;
      this.count = Math.max(this.count, cursor);
      trace.count = this.count;
    }
    if (this.size !== undefined && this.count !== this.size) throw new Error('Incomplete transfer');
    trace.mark(`Received ${this.count} bytes`);
  }
}
function downloadURL(raw: string, base?: URL) {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    fail('Missing or invalid download URL.');
  }
  requireThat(
    raw.length <= 16384 &&
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      url.hostname,
    'Downloads require public HTTPS on port 443.',
  );
  return url;
}
export async function download(
  raw: string,
  path: string,
  max: number,
  trace: Trace,
  signal: AbortSignal,
  network: Network = publicNetwork,
  onRetryAfter?: RetryNotice,
) {
  let url = downloadURL(raw);
  const file = await open(path, 'r+');
  const partial = new Partial();
  try {
    let redirects = 0;
    let stalls = 0;
    while (true) {
      signal.throwIfAborted();
      trace.mark('Validate download host');
      const addresses = await network.resolve(url.hostname.replace(/^\[|\]$/g, ''));
      requireThat(
        addresses.length && addresses.every(publicAddress),
        'The download host does not resolve exclusively to public addresses.',
      );
      const ips = [...new Set(addresses)].sort((a, b) => isIP(a) - isIP(b));
      for (let i = 0; i < 24; i++) {
        const before = partial.count;
        let response: Wire | undefined;
        try {
          signal.throwIfAborted();
          trace.mark('GET waiting for response headers');
          response = await network.request(url, ips[i % ips.length] ?? '', partial.headers(), signal);
          if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
            requireThat(++redirects <= 3, 'Too many download redirects.');
            url = downloadURL(response.headers.location, url);
            await partial.reset(file);
            break;
          }
          checkHttp(response, 'Download', onRetryAfter);
          await partial.consume(response, file, max, trace, signal);
          return;
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof Problem && !transient(error)) throw error;
          stalls = partial.count > before ? 0 : stalls + 1;
          trace.mark(`Interrupted GET ${i + 1}, kept ${partial.count} bytes`);
          if ((stalls >= 3 || i >= 23) && error instanceof TemporaryHttpError) throw error;
          requireThat(stalls < 3 && i < 23, 'Download stalled. Try the recovery receipt.');
          response?.close();
          response = undefined;
          if (partial.size === undefined) await partial.reset(file);
          await delay(retryDelay(Math.max(0, stalls - 1), error), undefined, { signal });
        } finally {
          response?.close();
        }
      }
    }
  } finally {
    await file.close();
  }
}
