import { renderToStaticMarkup as render } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../web/i18n.js';
import { Estimate, price, source } from '../web/pricing.js';
import { historyChange, RestoreButton, restoreConfirmation, saveConfirmation } from '../web/restore.js';
import { TaskCancel } from '../web/task-cancel.js';

afterEach(() => setLocale('zh'));

describe('restore confirmation', () => {
  const backup = {
    revision: 'backup-a',
    history_days: 0,
    modified: 100,
    bytes: 2048,
    path: 'config.json.bak',
  };
  const data = { revision: 'current', config: {}, backup };
  it('asks before reducing retention in the editor and respects an omitted default', () => {
    const save = vi.fn();
    expect(saveConfirmation({}, { history_days: 30 }, save)).toBeUndefined();
    expect(saveConfirmation({ history_days: 0 }, { history_days: 0 }, save)).toBeUndefined();
    expect(saveConfirmation(null, {}, save)).toBeUndefined();
    expect(saveConfirmation(null, {}, save, true)?.message).toContain('超过 30 天');
    expect(saveConfirmation(null, { history_days: 0 }, save)?.message).toContain('立即清除');
    expect(saveConfirmation(null, { history_days: 366 }, save, true)).toBeUndefined();
    expect(saveConfirmation({}, { history_days: 'bad' }, save)).toBeUndefined();
    expect(saveConfirmation({ history_days: 90 }, {}, save)?.message).toContain('超过 30 天');
    const request = saveConfirmation({}, { history_days: 0 }, save);
    expect(request?.title).toBe('确认清理提交历史');
    expect(request?.message).toContain('立即清除');
    expect(save).not.toHaveBeenCalled();
    request?.onConfirm();
    expect(save).toHaveBeenCalledOnce();
  });
  it('hides unavailable backups and disables restore for a stale or busy editor', () => {
    const props = { data, dirty: false, disabled: false, onConfirm: vi.fn(), ask: vi.fn() };
    expect(render(<RestoreButton {...props} data={{ ...data, backup: null }} />)).toBe('');
    expect(render(<RestoreButton {...props} />)).toContain('恢复上一份备份');
    expect(render(<RestoreButton {...props} disabled />)).toContain('disabled');
  });
  it('uses the saved policy and sends exactly the version displayed before the dialog opened', () => {
    const onConfirm = vi.fn();
    const request = restoreConfirmation(data, backup, true, onConfirm);
    expect(request.message).toContain('30 天');
    expect(request.message).toContain('2.0 KB');
    expect(request.message).toContain('所有项目');
    expect(request.message).toContain('素材关联');
    expect(request.message).toContain('未保存的草稿');
    expect(onConfirm).not.toHaveBeenCalled();
    request.onConfirm();
    expect(onConfirm).toHaveBeenCalledWith({
      revision: 'current',
      backup_revision: 'backup-a',
      confirm_history: true,
    });
  });
  it('distinguishes shorter retention, unchanged policies, extensions and missing configurations', () => {
    const onConfirm = vi.fn();
    const request = restoreConfirmation(data, { ...backup, history_days: 31 }, false, onConfirm);
    expect(request.message).not.toContain('未保存的草稿');
    request.onConfirm();
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ confirm_history: false }));
    expect(historyChange(30, 7).message).toContain('超过 7 天');
    expect(historyChange(7, 7).destructive).toBe(false);
    expect(historyChange(0, 7).destructive).toBe(false);
    expect(historyChange(0, 0).destructive).toBe(true);
    expect(historyChange(null, 7).destructive).toBe(true);
    expect(restoreConfirmation({ ...data, config: null }, backup, false, onConfirm).message).not.toContain(
      '新的 .bak',
    );
    setLocale('en');
    expect(historyChange(30, 0).message).toContain('all projects');
    expect(historyChange(30, 7).message).toContain('older than 7 days');
  });
});

describe('task cancellation', () => {
  const task = { status: 'pending' as const, kind: 'poll', cancellable: true };
  const props = { task, confirming: false, busy: false, ask: vi.fn(), back: vi.fn(), cancel: vi.fn() };
  it('offers cancellation and a separate confirmation only on supported idle jobs', () => {
    expect(render(<TaskCancel {...props} />)).toContain('取消任务');
    expect(render(<TaskCancel {...props} confirming />)).toContain('确认取消');
    const busy = render(<TaskCancel {...props} confirming busy />);
    expect(busy).toContain('取消中');
    expect(busy.match(/disabled/g)).toHaveLength(2);
  });
  it.each([
    { status: 'download' },
    { status: 'in_use' },
    { kind: 'download' },
    { kind: null },
    { cancellable: false },
    { cancellable: undefined },
    { content_pending: true },
  ] as const)('does not show stale actions for %j', (patch) => {
    expect(render(<TaskCancel {...props} task={{ ...task, ...patch }} confirming />)).toBe('');
  });
});

describe('price and budget previews', () => {
  const budget = {
    daily_used_usd: 0,
    monthly_used_usd: 0,
    daily_remaining_usd: 0,
    monthly_remaining_usd: null,
    per_request_usd: 0.03,
    max_duration_seconds: 5,
  };
  const quote = { estimated_usd: 0.05, price_source: 'model', budget };
  it('shows pending, unpriced and very small charges distinctly from zero', () => {
    expect(render(<Estimate />)).toContain('正在核对');
    const unknown = render(
      <Estimate quote={{ estimated_usd: null, price_source: 'unknown', error_code: 'price_unknown' }} />,
    );
    expect(unknown).toContain('仍可能收费');
    expect(unknown).toContain('请先配置价格');
    expect(price(0)).toBe('$0.00');
    expect(price(0.0000005)).toBe('< $0.000001');
    expect(source('operation')).toBe('操作默认价');
    expect(source()).toBe('来源未记录');
  });
  it('distinguishes amount and duration limits, including an unlimited balance', () => {
    const amount = render(<Estimate quote={{ ...quote, error_code: 'budget_exceeded' }} />);
    expect(amount).toContain('超出预算限制');
    expect(amount).toContain('今日剩余 $0.00');
    expect(amount).toContain('未设上限');
    expect(
      render(<Estimate quote={{ ...quote, error_code: 'budget_exceeded', error_field: 'duration' }} />),
    ).toContain('超过 5 秒');
    expect(
      render(
        <Estimate
          quote={{
            ...quote,
            budget: {
              ...budget,
              daily_remaining_usd: null,
              monthly_remaining_usd: 1,
              per_request_usd: undefined,
            },
          }}
        />,
      ),
    ).toContain('$1.00');
  });
});
