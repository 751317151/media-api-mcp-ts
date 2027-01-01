import { Undo2 } from 'lucide-react';
import { DEFAULT_HISTORY_DAYS, MAX_HISTORY_DAYS } from '../src/core/limits.js';
import type { ConfirmRequest } from './confirm.js';
import { tr } from './i18n.js';
import { type State, time } from './ui.js';

export type RestoreInput = { revision: string; backup_revision: string; confirm_history: boolean };
export type Restore = (input: RestoreInput) => Promise<State>;
type Snapshot = Pick<State, 'backup' | 'revision'> & { config: { history_days?: number } | null };

export function savedDays(config: Snapshot['config']) {
  return config ? (config.history_days ?? DEFAULT_HISTORY_DAYS) : null;
}

export function historyChange(previous: number | null, days: number) {
  const destructive = days === 0 || previous === null || days < previous;
  let message =
    previous === null
      ? tr('提交历史将保留 {} 天。', days)
      : previous === days
        ? tr('提交历史保留期仍为 {} 天。', days)
        : tr('提交历史保留期将从 {} 天改为 {} 天。', previous, days);
  if (destructive) {
    message +=
      days === 0
        ? tr('将关闭历史记录，立即清除该配置下所有项目的提交历史、图片提示词和素材关联。')
        : tr('该配置下所有项目中超过 {} 天的提交历史、图片提示词和素材关联将被清理。', days);
    message += tr('配置备份无法恢复这些记录。项目文件、回执和预算记录会保留。');
  }
  return { message, destructive };
}

// 新建配置也可能沿用删除最后一个接口之前的历史。省略字段会恢复默认天数。
export function saveConfirmation(
  config: Snapshot['config'],
  draft: unknown,
  onConfirm: () => void,
  historyMayExist = false,
): ConfirmRequest | undefined {
  if (!draft || typeof draft !== 'object') return;
  const value = 'history_days' in draft ? draft.history_days : undefined;
  const days = value === undefined ? DEFAULT_HISTORY_DAYS : value;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > MAX_HISTORY_DAYS) return;
  const previous = savedDays(config);
  if (previous === null ? !historyMayExist && days !== 0 : days >= previous) return;
  return {
    title: tr('确认清理提交历史'),
    message: historyChange(previous, days).message,
    confirmLabel: tr('保存并确认清理'),
    danger: true,
    onConfirm,
  };
}

export function restoreConfirmation(
  { config, revision }: Snapshot,
  backup: NonNullable<State['backup']>,
  dirty: boolean,
  onConfirm: (input: RestoreInput) => void,
): ConfirmRequest {
  const policy = historyChange(savedDays(config), backup.history_days);
  const input = { revision, backup_revision: backup.revision, confirm_history: policy.destructive };
  return {
    title: tr('恢复上一份备份'),
    message:
      tr(
        '备份保存于 {}，大小 {}。',
        time.format(backup.modified),
        `${(backup.bytes / 1024).toFixed(1)} KB`,
      ) +
      (config ? tr('当前配置会保存为新的 .bak 备份。') : tr('恢复后将移除已使用的 .bak 备份。')) +
      policy.message +
      (dirty ? tr('未保存的草稿会被放弃。') : ''),
    confirmLabel: policy.destructive ? tr('恢复并确认清理') : tr('恢复备份'),
    danger: true,
    onConfirm: () => onConfirm(input),
  };
}

export function RestoreButton({
  data,
  dirty,
  disabled,
  ask,
  onConfirm,
}: {
  data: Snapshot;
  dirty: boolean;
  disabled: boolean;
  ask: (request: ConfirmRequest) => void;
  onConfirm: (input: RestoreInput) => void;
}) {
  const backup = data.backup;
  if (!backup) return null;
  return (
    <button
      className="secondary"
      type="button"
      disabled={disabled}
      onClick={() => ask(restoreConfirmation(data, backup, dirty, onConfirm))}
    >
      <Undo2 size={16} />
      {tr('恢复上一份备份')}
    </button>
  );
}
