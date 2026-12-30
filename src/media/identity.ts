import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { basename, relative, sep } from 'node:path';
import type { Medium } from '../core/config.js';
export function versionOf(s: Stats) {
  return createHash('sha256')
    .update(JSON.stringify([s.dev, s.ino, s.birthtimeMs, s.ctimeMs, s.mtimeMs, s.size]))
    .digest('hex');
}
export function mediaName(name: string, kind: Medium) {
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
