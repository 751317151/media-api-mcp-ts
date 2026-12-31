import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import type { Config, Medium } from '../core/config.js';
export function versionOf(s: Stats) {
  return createHash('sha256')
    .update(JSON.stringify([s.dev, s.ino, s.birthtimeMs, s.ctimeMs, s.mtimeMs, s.size]))
    .digest('hex');
}
function sharedOutput({ outputs: { audio, video } }: Config) {
  return audio === video || (process.platform === 'win32' && audio.toLowerCase() === video.toLowerCase());
}
export function mediaName(name: string, kind: Medium, cfg?: Config) {
  // 新音频使用 .weba。保留单独音频目录中的旧 .webm，共用目录时只按视频识别。
  if (cfg && kind === 'audio' && name.endsWith('.webm') && sharedOutput(cfg)) return false;
  if (!/^\d{14}-[\da-f]{8}-[\da-f]{3}-\d+\.[a-z0-9]+$/.test(name)) return false;
  return {
    image: /\.(png|jpg|webp)$/,
    video: /\.(mp4|mov|webm)$/,
    audio: /\.(mp3|ogg|aac|flac|wav|m4a|webm|weba)$/,
  }[kind].test(name);
}

// IDs identify a published path within one resolved workspace. They never confer read permission.
export function assetReference(root: string, path: string, kind: Medium) {
  const relative_path = relative(root, path).split(sep).join('/');
  const scope = process.platform === 'win32' ? root.toLowerCase() : root;
  const digest = createHash('sha256')
    .update(JSON.stringify([scope, kind, relative_path]))
    .digest('hex')
    .slice(0, 32);
  return { relative_path, asset_id: `asset:${kind}:${digest}:${basename(path)}` };
}

// 只合并同一工作区、同一共享目录下可重新计算出精确 ID 的旧标签。
export function webmAlias(root: string, cfg: Config | undefined, id: string) {
  if (!cfg || !id.endsWith('.webm') || !sharedOutput(cfg)) return;
  const [, kind, , name] = id.split(':');
  if (!name || (kind !== 'video' && kind !== 'audio') || !mediaName(name, kind)) return;
  if (assetReference(root, join(root, cfg.outputs[kind], name), kind).asset_id !== id) return;
  const other = kind === 'video' ? 'audio' : 'video';
  return assetReference(root, join(root, cfg.outputs[other], name), other).asset_id;
}
