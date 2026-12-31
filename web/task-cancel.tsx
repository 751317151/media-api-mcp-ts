import { tr } from './i18n.js';
import type { State } from './ui.js';

type Task = Pick<State['tasks'][number], 'status' | 'kind' | 'content_pending' | 'cancellable'>;

export function TaskCancel({
  task,
  confirming,
  busy,
  ask,
  back,
  cancel,
}: {
  task: Task;
  confirming: boolean;
  busy: boolean;
  ask: () => void;
  back: () => void;
  cancel: () => void;
}) {
  if (!task.cancellable || task.status !== 'pending' || task.kind !== 'poll' || task.content_pending)
    return null;
  if (!confirming)
    return (
      <button type="button" className="secondary" disabled={busy} onClick={ask}>
        {tr('取消任务')}
      </button>
    );
  return (
    <span className="receipt-cancel">
      <button type="button" className="secondary" disabled={busy} onClick={cancel}>
        {busy ? tr('取消中…') : tr('确认取消')}
      </button>
      <button type="button" className="secondary" disabled={busy} onClick={back}>
        {tr('返回')}
      </button>
    </span>
  );
}
