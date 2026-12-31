import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { actions, type Config, medium, operation, outputFor, type Target } from '../core/config.js';
import { endpoint } from '../providers/adapter.js';
import type { Receipt } from './store.js';

// 生成回执与检查当前配置时使用完全相同的路径和 HTTP 方法。
export function receiptRoutes(profile: Target['profile'], poll: Target['op']['poll']) {
  return {
    endpoint: poll ? endpoint(profile, poll.path, '{id}') : '',
    cancelEndpoint: poll?.cancel
      ? `${poll.cancel.method} ${endpoint(profile, poll.cancel.path, '{id}')}`
      : undefined,
    contentEndpoint: poll?.content_path ? endpoint(profile, poll.content_path, '{id}') : undefined,
  };
}

// 目录只持久化匹配标记，分页时无需解开受保护的回执，也不会返回接口地址。
function cancelBinding(
  entry: Pick<Receipt, 'profile' | 'action' | 'endpoint' | 'contentEndpoint' | 'cancelEndpoint'>,
  output: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        entry.profile,
        entry.action,
        output,
        entry.endpoint,
        entry.contentEndpoint,
        entry.cancelEndpoint,
      ]),
    )
    .digest('hex');
}

export function receiptCancelBinding(root: string, entry: Receipt) {
  return cancelBinding(entry, relative(root, entry.output).split(sep).join('/'));
}

export function cancelBindings(cfg: Config) {
  const bindings = new Set<string>();
  for (const [name, profile] of Object.entries(cfg.profiles)) {
    for (const action of actions) {
      const poll = operation(profile, action)?.poll;
      if (poll?.cancel)
        bindings.add(
          cancelBinding(
            { profile: name, action, ...receiptRoutes(profile, poll) },
            outputFor(cfg, medium(action)),
          ),
        );
    }
  }
  return bindings;
}
