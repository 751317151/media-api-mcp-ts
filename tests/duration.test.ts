import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { inspectFile } from '../src/media/files.js';
import { wav } from './support.js';

async function inspect(data: Buffer, kind: 'audio' | 'video' = 'audio') {
  const dir = await mkdtemp(join(tmpdir(), 'duration-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture');
  await writeFile(file, data);
  return inspectFile(file, kind, false);
}
it('reads PCM with padded chunks and skips inconsistent WAV headers', async () => {
  const raw = wav();
  const data = Buffer.concat([
    raw.subarray(0, 12),
    Buffer.from('4a554e4b01000000ff00', 'hex'),
    raw.subarray(12),
  ]);
  data.writeUInt32LE(data.length - 8, 4);
  expect(await inspect(data)).toHaveProperty('duration_seconds', 0.05);
  for (const [offset, value] of [
    [28, 0],
    [40, 801],
    [16, 0xffffffff],
  ] as const) {
    const bad = wav();
    bad.writeUInt32LE(value, offset);
    expect(await inspect(bad)).not.toHaveProperty('duration_seconds');
  }
});
it('reads FLAC STREAMINFO and skips unknown sample counts', async () => {
  const buf = Buffer.alloc(64);
  buf.write('fLaC');
  buf.writeUInt32BE(0x80000022, 4);
  buf.writeBigUInt64BE((48000n << 44n) | (15n << 36n) | 72000n, 18);
  expect(await inspect(buf)).toHaveProperty('duration_seconds', 1.5);
  buf.writeUInt32BE(0, 22);
  expect(await inspect(buf)).not.toHaveProperty('duration_seconds');
});
function box(type: string, body: Buffer) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8);
  header.write(type, 4);
  return Buffer.concat([header, body]);
}
it('handles extended box lengths and ignores invalid timing or box boundaries', async () => {
  const header = Buffer.alloc(100);
  header.writeUInt32BE(24, 12);
  header.writeUInt32BE(48, 16);
  const outer = Buffer.alloc(16);
  outer.writeUInt32BE(1);
  outer.write('moov', 4);
  outer.writeBigUInt64BE(124n, 8);
  const movie = () => Buffer.concat([box('ftyp', Buffer.from('isom')), outer, box('mvhd', header)]);
  expect(await inspect(movie(), 'video')).toHaveProperty('duration_seconds', 2);
  header.writeUInt32BE(0, 12);
  expect(await inspect(movie(), 'video')).not.toHaveProperty('duration_seconds');
  header.writeUInt32BE(24, 12);
  outer.writeBigUInt64BE(5n, 8);
  expect(await inspect(movie(), 'video')).not.toHaveProperty('duration_seconds');
});
it.each([0, 1])('reads mvhd v%i after a large mdat without scanning media data', async (version) => {
  const header = Buffer.alloc(version ? 112 : 100);
  header.writeUInt8(version, 0);
  header.writeUInt32BE(1000, version ? 20 : 12);
  if (version) header.writeBigUInt64BE(2250n, 24);
  else header.writeUInt32BE(2250, 16);
  const film = (brand: string) =>
    Buffer.concat([
      box('ftyp', Buffer.from(brand)),
      box('mdat', Buffer.alloc(70000)),
      box('moov', box('mvhd', header)),
    ]);
  expect(await inspect(film('isom'), 'video')).toHaveProperty('duration_seconds', 2.25);
  expect(await inspect(film('M4A '))).toHaveProperty('duration_seconds', 2.25);
  expect(await inspect(film('qt  ').subarray(0, -1), 'video')).not.toHaveProperty('duration_seconds');
  header.fill(255, version ? 24 : 16);
  expect(await inspect(film('isom'), 'video')).not.toHaveProperty('duration_seconds');
});
