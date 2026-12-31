// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../web/api.js';
import type { State } from '../web/ui.js';
import { notifyTabs, useAutoStatus, watchTabs } from '../web/webdav-status.js';

vi.mock('../web/api.js', () => ({ request: vi.fn() }));
const read = vi.mocked(request);
const latest = { current: 0 };
let root: Root;
let host: HTMLDivElement;
let changed: ReturnType<typeof useAutoStatus>;
let hidden = false;
const current = { result: 'current', connection_revision: 'dav', checked_at: 1 } as const;
function Panel({ enabled = true, busy = false, synced = '' }) {
  const [data, setData] = useState<State | undefined>({
    revision: 'local',
    auto_sync: enabled
      ? { ...current, remote: synced ? { local_revision: synced } : undefined }
      : undefined,
  } as State);
  const [refresh, setRefresh] = useState(0);
  changed = useAutoStatus(data, setData, busy, latest, setRefresh);
  return (
    <span>
      {data?.auto_sync?.result ?? 'off'} {refresh}
    </span>
  );
}
function visibility(value: boolean) {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
}
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe('WebDAV console progress', () => {
  beforeEach(() => {
    latest.current = 0;
    hidden = false;
    read.mockReset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('reads local progress once, stays idle and resumes with a single local read', async () => {
    const pending = Promise.withResolvers<Response>();
    read.mockResolvedValueOnce(Response.json(current)).mockReturnValueOnce(pending.promise);
    await act(() => root.render(<Panel />));
    expect(read.mock.calls[0]?.[1]?.method).toBe('GET');
    await advance(60000);
    expect(read).toHaveBeenCalledTimes(1);
    visibility(true);
    await advance(60000);
    expect(read).toHaveBeenCalledTimes(1);
    visibility(false);
    visibility(false);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[1]?.method).toBe('GET');
    await act(() => pending.resolve(Response.json({ ...current, remote: { local_revision: 'new' } })));
    expect(host.textContent).toBe('current 1');
  });
  it('reconciles mismatched snapshots once even if progress has not changed', async () => {
    const progress = { ...current, remote: { local_revision: 'new' } };
    read.mockImplementation(async () => Response.json(progress));
    await act(() => root.render(<Panel synced="new" />));
    expect(host.textContent).toBe('current 1');
    // 即使磁盘又被外部程序修改，同一份进度也不能导致每次轮询都重读整个工作区。
    await act(() => root.render(<Panel busy synced="new" />));
    await act(() => root.render(<Panel synced="new" />));
    await advance(15000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe('current 1');
    progress.remote.local_revision = 'newer';
    await act(() => visibility(false));
    expect(host.textContent).toBe('current 2');
  });
  it('invalidates a pending workspace read when connection settings are saved', async () => {
    await act(() => root.render(<Panel busy />));
    await act(() => changed());
    expect(latest.current).toBe(1);
    expect(host.textContent).toBe('off 1');
  });
  it('does not retry idle reads and ignores a response superseded by a save', async () => {
    const pending = Promise.withResolvers<Response>();
    read.mockRejectedValueOnce(new Error('unavailable')).mockReturnValueOnce(pending.promise);
    await act(() => root.render(<Panel />));
    await advance(5000);
    expect(read).toHaveBeenCalledTimes(1);
    visibility(false);
    expect(read.mock.calls.map(([, opts]) => opts?.method)).toEqual(['GET', 'GET']);
    latest.current++;
    await act(() => pending.resolve(Response.json({ result: 'conflict' })));
    expect(host.textContent).toBe('current 0');
  });
  it('cancels unfinished requests while refreshing and tracks disabling the connection', async () => {
    const pending = Promise.withResolvers<Response>();
    read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json(null));
    await act(() => root.render(<Panel />));
    await act(() => root.render(<Panel busy />));
    expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(() => pending.resolve(Response.json({ result: 'conflict' })));
    await act(() => root.render(<Panel />));
    await act(() => visibility(false));
    expect(host.textContent).toBe('off 0');
    await advance(60000);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('works without cross-tab access and checks scheduled progress after one second', async () => {
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor() {
          throw new Error('blocked');
        }
      },
    );
    await act(() => root.render(<Panel enabled={false} />));
    await advance(60000);
    expect(read).not.toHaveBeenCalled();
    read
      .mockResolvedValueOnce(Response.json({ result: 'scheduled' }))
      .mockResolvedValueOnce(Response.json(current));
    await act(() => changed('dav'));
    expect(host.textContent).toBe('checking 1');
    await advance(1000);
    expect(host.textContent).toBe('scheduled 1');
    await advance(1000);
    expect(host.textContent).toBe('current 1');
    await advance(60000);
    expect(read).toHaveBeenCalledTimes(2);
    await act(() => changed());
    expect(host.textContent).toBe('off 2');
  });
  it('waits for the advertised retry time and stops after the final failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    read
      .mockResolvedValueOnce(Response.json({ result: 'retry', retry_at: Date.now() + 15000 }))
      .mockResolvedValueOnce(Response.json({ result: 'failed' }));
    await act(() => root.render(<Panel />));
    expect(host.textContent).toBe('retry 0');
    await advance(14999);
    expect(read).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(host.textContent).toBe('failed 0');
    await advance(60000);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('shares one channel, sends only change types and ignores unknown messages', async () => {
    const post = vi.fn();
    const close = vi.fn();
    let channel: EventTarget;
    vi.stubGlobal(
      'BroadcastChannel',
      class extends EventTarget {
        postMessage = post;
        close = close;
        constructor() {
          super();
          channel = this;
        }
      },
    );
    const listener = vi.fn();
    const stop = watchTabs(listener);
    await act(() => root.render(<Panel enabled={false} />));
    notifyTabs('workspace');
    expect(post.mock.calls).toEqual([['workspace']]);
    await act(() => {
      for (const data of [{}, 'unknown', 'manual', 'connection', 'workspace'])
        channel.dispatchEvent(new MessageEvent('message', { data }));
    });
    expect(listener.mock.calls).toEqual([['manual'], ['connection'], ['workspace']]);
    expect(host.textContent).toBe('off 3');
    stop?.();
    expect(close).not.toHaveBeenCalled();
    await act(() => root.render(null));
    expect(close).toHaveBeenCalledOnce();
  });
});
