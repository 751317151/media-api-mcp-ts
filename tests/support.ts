import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { onTestFinished } from 'vitest';
export async function sandbox() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'media-mcp-test-')));
  const root = join(base, 'space 项目');
  const other = join(base, 'other');
  const config = join(base, 'settings', 'config.json');
  await Promise.all([root, other, join(base, 'settings')].map((folder) => mkdir(folder)));
  onTestFinished(() => rm(base, { recursive: true, force: true, maxRetries: 4 }));
  return { base, root, other, config };
}
export function makePng(width = 9) {
  return sharp({ create: { width, height: 8, channels: 3, background: '#8152df' } })
    .png()
    .toBuffer();
}
export function wav() {
  const buffer = Buffer.alloc(844);
  buffer.write('RIFF');
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(800, 40);
  return buffer;
}
