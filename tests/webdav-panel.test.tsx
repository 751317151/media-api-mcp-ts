// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../web/i18n.js';
import type { State } from '../web/ui.js';
import { WebDavPanel } from '../web/webdav.js';

const initial = {
  url: 'https://example.org',
  path: 'test.json',
  user: '',
  revision: 'saved',
  source: 'local',
  auto_sync: true,
  sync_secrets: false,
  has_passphrase: false,
};
const workspace = { revision: 'draft', config: {} } as State;
const writes: Record<string, unknown>[] = [];
let host: HTMLDivElement;
let root: Root;

async function show(options: Partial<typeof initial> & { legacy_direction?: 'pull' | 'push' } = {}) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== '/api/webdav/settings')
      return Response.json({ configured: true, exists: true, plan: 'choose' });
    if (init.method !== 'PUT') return Response.json({ ...initial, ...options });
    const input = JSON.parse(String(init.body));
    writes.push(input);
    return Response.json({
      ...initial,
      revision: 'updated',
      sync_secrets: input.sync_secrets,
      has_passphrase: input.sync_secrets,
      auto_sync: input.auto_sync,
    });
  });
  await act(() =>
    root.render(
      <WebDavPanel
        active
        data={workspace}
        dirty={false}
        webdav={vi.fn()}
        autoChanged={vi.fn()}
        saving={false}
        setSaving={vi.fn()}
        syncing={false}
        setSyncing={vi.fn()}
        onDirty={vi.fn()}
        onPull={vi.fn()}
      />,
    ),
  );
}

function field(name: string) {
  const label = [...host.querySelectorAll('label')].find((element) => element.textContent?.trim() === name);
  const input = label?.querySelector('input');
  if (!input) throw new Error(name);
  return input;
}
async function fill(name: string, text: string) {
  const input = field(name);
  await act(() => {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function click(name: string) {
  const button = [...host.querySelectorAll('button')].find(
    (element) => element.textContent?.trim() === name,
  );
  if (!button || button.disabled) throw new Error(name);
  await act(() => button.click());
}

describe('WebDAV sync preferences', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setLocale('zh');
    writes.length = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  it('shows legacy direction until a user explicitly saves the single switch', async () => {
    await show({ legacy_direction: 'pull' });
    expect(host.textContent).toContain('当前仅自动拉取');
    expect(writes).toHaveLength(0);
    await click('保存 WebDAV 设置');
    expect(writes).toEqual([
      {
        url: initial.url,
        path: initial.path,
        user: '',
        revision: 'saved',
        auto_sync: true,
        sync_secrets: false,
      },
    ]);
    expect(host.textContent).not.toContain('当前仅自动拉取');
  });
  it('validates Unicode length, sends the passphrase once, then clears both fields', async () => {
    await show();
    await act(() => field('加密同步 API 密钥').click());
    for (const secret of ['     short     ', '🔐'.repeat(11)]) {
      await fill('同步密码', secret);
      await fill('确认同步密码', secret);
      await click('保存 WebDAV 设置');
      expect(host.textContent).toContain('至少需要 12 个字符');
    }
    const phrase = '🔐'.repeat(12);
    await fill('同步密码', phrase);
    await fill('确认同步密码', phrase);
    await click('保存 WebDAV 设置');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ passphrase: phrase, sync_secrets: true });
    expect(field('同步密码').value).toBe('');
    expect(field('确认同步密码').value).toBe('');
    await act(() => field('自动同步').click());
    await click('保存 WebDAV 设置');
    expect(writes[1]).toMatchObject({ auto_sync: false, sync_secrets: true });
    expect(writes[1]).not.toHaveProperty('passphrase');
  });
  it('requires confirmation before removing the previous sync passphrase', async () => {
    await show({ sync_secrets: true, has_passphrase: true });
    await act(() => field('加密同步 API 密钥').click());
    await click('保存 WebDAV 设置');
    expect(host.textContent).toContain('旧同步密码将被移除');
    expect(writes).toHaveLength(0);
    await click('确认更改');
    expect(writes[0]).toMatchObject({ sync_secrets: false });
    expect(writes[0]).not.toHaveProperty('passphrase');
  });
});
