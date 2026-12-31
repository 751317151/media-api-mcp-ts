// @vitest-environment happy-dom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryConfirmation, request } from '../web/api.js';
import { ConfirmDialog, TestConfirmDialog } from '../web/confirm.js';
import { setLocale } from '../web/i18n.js';
import { RestoreButton } from '../web/restore.js';
import type { Draft } from '../web/studio-shared.js';
import { SubmissionPanel, useSubmission } from '../web/submission.js';

const send = vi.fn<typeof fetch>();
let root: Root;
let host: HTMLDivElement;
let latest: ReturnType<typeof useSubmission>;
const workspace = { request_scope: 'first', revision: 'v1', active_requests: [] };
function Panel({ scope = 'first', visible = true }) {
  latest = useSubmission({ ...workspace, request_scope: scope }, visible);
  return <SubmissionPanel tracking={latest} activity />;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', send.mockReset());
  setLocale('zh');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('submission tracking in a mounted console', () => {
  it('tracks the current scope, refreshes manually and discards rejected reservations', async () => {
    await act(() => root.render(<Panel visible={false} />));
    expect(host.textContent).toBe('');
    await act(() => {
      expect(latest.start('local-id')).toBe(true);
    });
    expect(host.textContent).toContain('准备中');
    expect(latest.warning).toBe(true);
    expect(sessionStorage.getItem('media-test-first')).toBe('local-id');
    await act(() => latest.finish('local-id'));
    expect(send).not.toHaveBeenCalled();
    send
      .mockResolvedValueOnce(Response.json({ phase: 'recoverable', next_action: 'check_receipts' }))
      .mockResolvedValueOnce(Response.json({ phase: 'completed', next_action: 'none' }));
    await act(() => root.render(<Panel />));
    expect(host.textContent).toContain('可恢复');
    await act(() => host.querySelector('button')?.click());
    expect(host.textContent).toContain('已保存');
    expect(latest.warning).toBe(false);
    await act(() => root.render(<Panel scope="other" visible={false} />));
    expect(host.textContent).toBe('');
    await act(() => {
      latest.start('other-id');
    });
    await act(() => latest.finish('other-id', true));
    expect(sessionStorage.getItem('media-test-other')).toBeNull();
    expect(host.textContent).toContain('未提交');
    expect(sessionStorage.getItem('media-test-first')).toBe('local-id');
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('keeps an unavailable session store from crashing the panel or starting an untracked test', async () => {
    const blocked = () => {
      throw new Error('unavailable');
    };
    vi.stubGlobal('sessionStorage', { getItem: blocked, setItem: blocked });
    await act(() => root.render(<Panel />));
    await act(() => {
      expect(latest.start('untracked')).toBe(false);
    });
    expect(send).not.toHaveBeenCalled();
  });
  it('keeps a rejected request out of the panel if storage is blocked during dispatch', async () => {
    await act(() => root.render(<Panel visible={false} />));
    await act(() => {
      expect(latest.start('rejected')).toBe(true);
    });
    vi.stubGlobal('sessionStorage', {
      removeItem: () => {
        throw new Error('blocked');
      },
    });
    await act(() => latest.finish('rejected', true));
    expect(latest.id).toBe('');
    expect(host.textContent).toContain('未提交');
  });
  it('does not replace the current status when a previous scope completes late', async () => {
    const first = Promise.withResolvers<Response>();
    sessionStorage.setItem('media-test-first', 'older');
    sessionStorage.setItem('media-test-other', 'newer');
    send
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(Response.json({ phase: 'cancelled', next_action: 'check_provider_history' }));
    await act(() => root.render(<Panel />));
    await act(() => root.render(<Panel scope="other" />));
    await act(async () => first.resolve(Response.json({ phase: 'completed', next_action: 'none' })));
    expect(host.textContent).toContain('已取消');
    expect(host.textContent).toContain('newer');
    expect(host.textContent).not.toContain('older');
  });
});

describe('history review in the browser', () => {
  it('closes on a backdrop click or a withdrawn request without approving cleanup', async () => {
    const close = vi.fn();
    const request = {
      title: 'check',
      message: 'review',
      confirmLabel: 'apply',
      danger: true,
      onConfirm: vi.fn(),
    };
    await act(() => root.render(<ConfirmDialog request={request} onClose={close} />));
    const dialog = host.querySelector('dialog');
    if (!dialog) throw Error('Missing dialog');
    expect(dialog.querySelector('.primary.danger')?.textContent).toBe('apply');
    expect(dialog.getAttribute('aria-describedby')).toBe(dialog.querySelector('p')?.id);
    await act(() => dialog.querySelector('p')?.click());
    expect(dialog.open).toBe(true);
    await act(() => dialog.click());
    expect(dialog.open).toBe(false);
    await act(() => root.render(<ConfirmDialog request={{ ...request }} onClose={close} />));
    await act(() => dialog.querySelector<HTMLButtonElement>('.icon-btn')?.click());
    expect(dialog.open).toBe(false);
    await act(() => root.render(<ConfirmDialog request={{ ...request }} onClose={close} />));
    await act(() => root.render(<ConfirmDialog onClose={close} />));
    expect(dialog.open).toBe(false);
    expect(dialog.textContent).toBe('');
    expect(request.onConfirm).not.toHaveBeenCalled();
  });
  it('ignores a delayed close event from a previous dialog after the next confirmation opens', async () => {
    const close = vi.fn();
    const submit = vi.fn();
    const show = (message: string) =>
      root.render(<ConfirmDialog request={{ message, onConfirm: submit }} onClose={close} />);
    await act(() => show('pull'));
    const dialog = host.querySelector('dialog');
    if (!dialog) throw Error('Missing dialog');
    expect(dialog.open).toBe(true);
    expect(document.activeElement?.textContent).toBe('取消');
    await act(() => dialog.querySelector<HTMLButtonElement>('button.primary')?.click());
    expect(submit).toHaveBeenCalledOnce();
    await act(() => show('cleanup'));
    expect(dialog.open).toBe(true);
    close.mockClear();
    await act(() => {
      dialog.dispatchEvent(new Event('close'));
    });
    expect(close).not.toHaveBeenCalled();
    await act(() => dialog.querySelector<HTMLButtonElement>('button.secondary')?.click());
    expect(close).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  });
  it('opens the private link once even with blocked storage and clears the fragment', async () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('sessionStorage', { getItem: blocked, setItem: blocked });
    const token = 'a'.repeat(43);
    history.replaceState(null, '', `/#${token}/test`);
    vi.resetModules();
    const api = await import('../web/api.js');
    expect(api.initialPage).toBe('studio');
    expect(location.hash).toBe('');
    send.mockResolvedValueOnce(Response.json({}));
    await api.request('/api/state');
    expect(send.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
    vi.resetModules();
    const reloaded = await import('../web/api.js');
    send.mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(reloaded.request('/api/state')).rejects.toThrow(/控制台链接|console link/i);
  });
  it('submits the backup that opened the dialog, even after a workspace refresh', async () => {
    const ask = vi.fn();
    const apply = vi.fn();
    const view = (revision: string) => (
      <RestoreButton
        data={{
          revision: 'local',
          config: { history_days: 30 },
          backup: { path: 'config.bak', revision, history_days: 7, bytes: 256, modified: 1000 },
        }}
        dirty
        disabled={false}
        ask={ask}
        onConfirm={apply}
      />
    );
    await act(() => root.render(view('first')));
    await act(() => host.querySelector('button')?.click());
    await act(() => root.render(view('second')));
    expect(apply).not.toHaveBeenCalled();
    ask.mock.calls[0]?.[0].onConfirm();
    expect(apply).toHaveBeenCalledWith({
      revision: 'local',
      backup_revision: 'first',
      confirm_history: true,
    });
  });
  it('distinguishes a history change from a WebDAV upload conflict or a transport error', async () => {
    const token = 'a'.repeat(64);
    send
      .mockResolvedValueOnce(
        Response.json(
          { code: 'history_confirmation', history_days: 0, confirmation: token, error: 'review' },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json({ code: 'webdav_conflict', error: 'remote' }, { status: 409 }))
      .mockRejectedValueOnce(new DOMException('expired', 'TimeoutError'));
    await expect(request('/api/webdav')).rejects.toEqual(new HistoryConfirmation('review', 0, token));
    await expect(request('/api/webdav')).rejects.toMatchObject({ code: 'webdav_conflict' });
    await expect(request('/api/webdav')).rejects.toThrow(/超时/);
  });
});

describe('test submission review', () => {
  it('keeps submission disabled while awaiting a quote, over budget, stale or already sending', async () => {
    const dialog = createRef<HTMLDialogElement>();
    const submit = vi.fn();
    const close = vi.fn();
    await act(() => root.render(<Panel visible={false} />));
    const draft: Draft = {
      request_id: 'review-only',
      revision: 'v1',
      endpoint: 'https://example.org/v1/edit',
      files: [{ id: 'one', name: 'ref.png', bytes: 10, output: 'out', revision: 'file-v1' }],
      operation: { path: 'edit', transport: 'multipart' },
      args: {
        profile: 'studio',
        model: 'demo',
        prompt: 'local draft',
        capability: 'edit',
        n: 2,
        voice: undefined,
        speed: undefined,
        duration: undefined,
        fps: undefined,
        size: '768x512',
        params: { seed: 8 },
      },
    };
    const quote = { estimated_usd: 0.04, price_source: 'model' };
    const props = {
      draft,
      capability: 'edit' as const,
      kind: 'image' as const,
      revision: 'v1',
      tracking: { ...latest, warning: true },
      quoteError: '',
      busy: false,
      dialog,
      onClose: close,
      onSubmit: submit,
    };
    const button = () => host.querySelector<HTMLButtonElement>('.primary');
    for (const patch of [
      {},
      { quoteError: 'offline' },
      { quote: { ...quote, error_code: 'budget_exceeded' } },
      { quote, busy: true },
      { quote, revision: 'v2' },
    ]) {
      await act(() => root.render(<TestConfirmDialog {...props} {...patch} />));
      expect(button()?.disabled).toBe(true);
      await act(() => button()?.click());
    }
    expect(submit).not.toHaveBeenCalled();
    expect(host.textContent).toContain('接口配置已变化');
    expect(host.textContent).toContain('可能重复收费');
    expect(host.textContent).toContain('ref.png');
    expect(host.textContent).toContain('seed = 8');
    await act(() => root.render(<TestConfirmDialog {...props} quote={quote} />));
    expect(button()?.disabled).toBe(false);
    await act(() => button()?.click());
    expect(submit).toHaveBeenCalledOnce();
    const speech: Draft = {
      ...draft,
      operation: { path: 'speech' },
      files: [],
      args: { ...draft.args, capability: 'speech', model: '', voice: 'alto', speed: 1.2, n: undefined },
    };
    await act(() =>
      root.render(
        <TestConfirmDialog
          {...props}
          draft={speech}
          tracking={latest}
          capability="speech"
          kind="audio"
          quote={quote}
        />,
      ),
    );
    expect(host.textContent).toContain('朗读文本');
    expect(host.textContent).toContain('语速 1.2');
    expect(host.textContent).not.toContain('ref.png');
    await act(() => dialog.current?.showModal());
    await act(() => host.querySelector<HTMLButtonElement>('.secondary')?.click());
    expect(close).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });
});
