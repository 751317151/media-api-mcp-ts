import { renderToStaticMarkup as render } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../web/api.js';
import { SubmissionPanel, watchSubmission } from '../web/submission.js';

vi.mock('../web/api.js', () => ({ request: vi.fn(), localRetryDelays: [1000, 2000, 4000, 8000] }));
const read = vi.mocked(request);
const report = vi.fn();
const error = vi.fn();
let stop: (() => void) | undefined;
const result = (phase: string, next_action: string) => Response.json({ phase, next_action });

describe('latest local submission', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
    read.mockReset();
    report.mockClear();
    error.mockClear();
  });
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it.each(['completed', 'cancelled', 'failed'])(
    'tracks a worker to %s without repeating a generation request',
    async (phase) => {
      read
        .mockResolvedValueOnce(result('recoverable', 'check_receipts'))
        .mockResolvedValueOnce(result('downloading', 'wait'))
        .mockResolvedValueOnce(result(phase, 'none'));
      stop = watchSubmission('local-id', false, report, error);
      await vi.advanceTimersByTimeAsync(4999);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1001);
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ phase }));
      await vi.advanceTimersByTimeAsync(60000);
      window.dispatchEvent(new Event('online'));
      expect(read).toHaveBeenCalledTimes(3);
      for (const [url, init] of read.mock.calls) {
        expect(url).toBe('/api/submission');
        expect(JSON.parse(String(init?.body))).toEqual({ request_id: 'local-id' });
      }
    },
  );
  it('aborts stale reads and pauses hidden tabs, then resumes with an immediate query', async () => {
    const pending = Promise.withResolvers<Response>();
    read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(result('completed', 'none'));
    stop = watchSubmission('id', false, report, error);
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(result('waiting', 'wait'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(report).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ phase: 'completed' }));
  });
  it('limits retries for failed or missing local rows and resumes when online', async () => {
    read.mockRejectedValue(new Error('offline'));
    stop = watchSubmission('id', false, report, error);
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(5);
    expect(error).toHaveBeenLastCalledWith(true);
    read
      .mockResolvedValueOnce(result('unknown', 'check_provider_history'))
      .mockResolvedValueOnce(result('completed', 'none'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(7);
    expect(error).toHaveBeenLastCalledWith(false);
  });
  it('keeps a pending reservation visible and cancels all work on disposal', async () => {
    read.mockResolvedValueOnce(result('unknown', 'check_provider_history'));
    stop = watchSubmission('id', true, report, error);
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledWith({ phase: 'preparing' });
    stop();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['downloading', '下载中'],
    ['saving', '保存中'],
    ['uncertain', '结果待核对'],
    ['unknown', '无法确认是否提交'],
    ['failed', '服务商任务失败'],
  ])('distinguishes %s from successful completion', (phase, label) => {
    const status = {
      phase,
      next_action: ['uncertain', 'unknown', 'failed'].includes(phase) ? 'check_provider_history' : 'wait',
    };
    const tracking = {
      id: 'job',
      warning: true,
      error: false,
      start: vi.fn(),
      finish: vi.fn(),
      refresh: vi.fn(),
      active: [],
      status,
    };
    const html = render(<SubmissionPanel tracking={tracking} activity={false} />);
    expect(html).toContain(label);
    expect(html).toContain(status.next_action === 'wait' ? '请勿重复提交' : '请核对服务商账单');
    expect(html).not.toContain('已保存');
  });
  it('renders pickup, active and terminal states without leaking a stale receipt after completion', () => {
    const receipt = {
      task_id: 'receipt',
      kind: 'poll',
      status: 'pending' as const,
      content_pending: true,
      expires: 500,
      next_poll_at: 100,
      progress: null,
      resume_with: 'media_get_task',
    };
    const tracking = {
      id: 'id',
      warning: false,
      error: false,
      start: vi.fn(),
      finish: vi.fn(),
      refresh: vi.fn(),
      active: [{ id: 'other-job', phase: 'waiting', elapsed_ms: 4000 }],
      status: { phase: 'recoverable', receipts: [receipt], elapsed_ms: 2100 },
    };
    const html = render(<SubmissionPanel tracking={tracking} activity />);
    expect(html).toContain('已生成，待取件');
    expect(html).toContain('other-jo');
    expect(html).toContain('2 秒');
    const done = render(
      <SubmissionPanel
        tracking={{
          ...tracking,
          status: {
            phase: 'completed',
            next_action: 'check_files',
            assets: [{ asset_id: 'new-asset', relative_path: 'saved' }],
          },
        }}
        activity={false}
      />,
    );
    expect(done).toContain('new-asset');
    expect(done).not.toContain('receipt');
    expect(render(<SubmissionPanel tracking={{ ...tracking, error: true }} activity />)).toContain(
      '避免重复提交',
    );
  });
});
