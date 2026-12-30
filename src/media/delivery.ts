import { randomUUID } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';
import { type Medium, medium, type Target } from '../core/config.js';
import { fail, Problem, requireThat } from '../core/errors.js';
import type { Saved, Trace } from '../core/trace.js';
import { download, type Network } from '../core/transport.js';
import { discard, saveFile, temporary } from '../core/workspace.js';
import type { Asset } from '../providers/adapter.js';
import { mediaLimit, recordFor, type Session, ttl } from '../tasks/session.js';
import type { Claim } from '../tasks/store.js';
import { assetReference } from './catalog.js';
import { decode, type FileInfo, inspectFile } from './files.js';
import { versionOf } from './identity.js';

interface Slot {
  asset: Asset;
  index: number;
  ticket?: Claim;
  saved?: Saved;
  error?: string;
}
interface Batch {
  session: Session;
  poll?: Claim;
  out: string;
  kind: Medium;
  limit: number;
  signal: AbortSignal;
  preview: boolean;
  network?: Network;
}
/** Queue operations which must not overlap even when network requests are concurrent. */
function series() {
  let pending = Promise.resolve();
  return function schedule<T>(fn: () => Promise<T>) {
    const next = pending.then(fn);
    pending = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}
async function readSlot(
  batch: Batch,
  slot: Slot,
  path: string,
  trace: Trace,
  decodeOne: ReturnType<typeof series>,
): Promise<FileInfo> {
  const { asset } = slot;
  const { kind, limit, signal, preview } = batch;
  const validate = () => inspectFile(path, kind, preview);
  if (asset.file) return decodeOne(validate);
  if (asset.inline) {
    trace.mark(`Validate inline ${kind}`);
    try {
      return await decodeOne(async () => {
        const data = decode(asset.inline ?? '', limit);
        await writeFile(path, data);
        return validate();
      });
    } catch (error) {
      // Only malformed content permits a URL fallback. Disk failures must not cause a second transfer.
      if (!(error instanceof Problem) || !asset.url) throw error;
      trace.mark('Invalid inline result, using paired download URL');
    }
  }
  requireThat(asset.url, 'Expected a media URL or Base64 string at this position.');
  batch.session.stage('downloading');
  await download(asset.url, path, limit, trace, signal, batch.network, (until) =>
    batch.session.defer(slot.ticket ?? batch.poll, until),
  );
  trace.mark(`Validate downloaded ${kind}`);
  return decodeOne(validate);
}
async function processBatch(batch: Batch, slots: Slot[]) {
  const { session, signal, out, kind, poll } = batch;
  const { trace } = session;
  const decodeOne = series();
  const commit = series();
  const stamp = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${randomUUID().slice(0, 12)}`;
  async function processItem(item: Slot) {
    const current = trace.child(item.index);
    let temp = item.asset.file;
    try {
      signal.throwIfAborted();
      temp ??= await temporary(out);
      const path = temp;
      const info = await readSlot(batch, item, path, current, decodeOne);
      await commit(async () => {
        signal.throwIfAborted();
        current.mark(`Save ${kind}`);
        session.stage('saving');
        const { size: bytes } = await stat(path);
        const final = await saveFile(out, path, `${stamp}-${item.index}.${info.extension}`);
        item.saved = {
          ...info,
          path: final,
          ...assetReference(session.root, final, kind),
          bytes,
        };
        // Once publication starts, finish the task bookkeeping even on client cancellation.
        try {
          const published = await stat(final);
          await session.published(item.saved, item.index, published.mtimeMs, versionOf(published));
        } catch {
          trace.warn('Unable to verify published file. Check project assets.');
        }
        if (item.ticket) session.retire(item.ticket);
        else await session.cover(poll, item.asset.position);
      });
    } catch (e) {
      item.error = `${kind} ${item.index}. ${current.detail(signal.aborted ? signal.reason : e)}`;
    } finally {
      await discard(temp);
    }
  }
  const rank = (s: Slot) => (s.asset.inline || s.asset.file ? (s.asset.url ? 1 : 0) : 2);
  const queue = [...slots].sort((a, b) => rank(a) - rank(b));
  async function worker() {
    while (queue.length) {
      const item = queue.shift();
      if (item) await processItem(item);
    }
  }
  await Promise.all([worker(), worker()]);
  for (const item of slots) {
    if (item.saved) trace.saved.push(item.saved);
    if (item.error) trace.errors.push(item.error);
  }
}
export async function deliver(
  session: Session,
  target: Target,
  out: string,
  results: Asset[],
  n: number,
  preview: boolean,
  signal: AbortSignal,
  poll?: Claim,
  network?: Network,
) {
  const previous = new Set(poll?.entry.covered ?? []);
  const combined = new Set([...previous, ...results.map((a) => a.position)]);
  requireThat(combined.size <= n, 'Media positions changed. Check result mapping before recovery.');
  const kind = medium(target.action);
  const slots: Slot[] = [];
  const flat = results.every((a) => /^\d+$/.test(a.position));
  for (const [i, asset] of results.entries()) {
    if (previous.has(asset.position)) continue;
    const slot: Slot = { asset, index: flat ? Number(asset.position) + 1 : i + 1 };
    slots.push(slot);
    if (asset.url?.startsWith('https://')) {
      slot.ticket = await session.track(
        recordFor(target, out, 1, 'download', asset.url, session.history),
        ttl(target),
        slot.index,
      );
      if (slot.ticket) await session.cover(poll, asset.position);
    }
  }
  await processBatch(
    { session, poll, out, kind, limit: mediaLimit(target), signal, preview, network },
    slots,
  );
  if (combined.size < n)
    session.trace.errors.push(`Provider returned ${combined.size} of ${n} requested results.`);
  if (!slots.length && !session.trace.errors.length)
    fail('Already handled. Check status and existing files.');
}
export async function redownload(
  session: Session,
  ticket: Claim,
  preview: boolean,
  signal: AbortSignal,
  network?: Network,
) {
  const { entry } = ticket;
  await processBatch(
    {
      session,
      out: entry.output,
      kind: medium(entry.action),
      limit: entry.max ?? 24 * 1024 * 1024,
      signal,
      preview,
      network,
    },
    [{ asset: { url: entry.value, position: '0' }, index: 1, ticket }],
  );
}
