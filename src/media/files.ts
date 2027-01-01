import { open, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import sharp from 'sharp';
import type { Medium } from '../core/config.js';
import { fail, IMAGE_LIMIT, Problem, requireThat } from '../core/errors.js';
import { inputPath } from '../core/workspace.js';
import type { FileInput } from '../providers/adapter.js';
import { flacDuration, movieDuration, wavDuration } from './duration.js';
import { assetReference, mediaName, versionOf } from './identity.js';

export interface FileInfo {
  duration_seconds?: number;
  mime: string;
  extension: string;
  preview?: string;
  width?: number;
  height?: number;
}
export async function inspectImage(
  data: Buffer,
  preview: boolean | 'thumbnail' = false,
): Promise<FileInfo> {
  requireThat(data.length > 0 && data.length <= IMAGE_LIMIT, 'Empty or oversized image.');
  try {
    // Reject unsupported formats before decoding, including SVG and animated images.
    requireThat(
      data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        data.subarray(0, 2).equals(Buffer.from([255, 216])) ||
        data.toString('ascii', 8, 12) === 'WEBP',
      'Expected PNG, JPEG or WebP.',
    );
    const img = sharp(data, { failOn: 'warning', limitInputPixels: 16777216 });
    const meta = await img.metadata();
    requireThat(
      ['png', 'webp', 'jpeg'].includes(meta.format) &&
        (meta.pages ?? 1) === 1 &&
        meta.width * meta.height <= 16777216,
      'Images must be static and at most 16,777,216 pixels.',
    );
    if (meta.format === 'png') {
      for (let pos = 8; pos + 8 <= data.length; pos += data.readUInt32BE(pos) + 12) {
        const type = data.toString('ascii', pos + 4, pos + 8);
        requireThat(type !== 'acTL', 'Animated PNG is unsupported.');
        if (type === 'IDAT') break;
      }
      requireThat(data.subarray(-8, -4).toString() === 'IEND', 'Incomplete PNG.');
    }
    const info: FileInfo = {
      mime: `image/${meta.format}`,
      extension: meta.format === 'jpeg' ? 'jpg' : meta.format,
      width: meta.width,
      height: meta.height,
    };
    // Force a full decode even when the caller disabled preview.
    if (preview === 'thumbnail') {
      // 缩略图按 EXIF 方向显示，宽高也要与浏览器中看到的原图一致。
      if (meta.orientation && meta.orientation >= 5 && meta.orientation <= 8)
        [info.width, info.height] = [meta.height, meta.width];
      info.preview = (
        await img
          .rotate()
          .resize({ width: 520, height: 900, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer()
      ).toString('base64');
    } else if (preview)
      info.preview = (
        await img
          .rotate()
          .resize(896, 896, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 88 })
          .toBuffer()
      ).toString('base64');
    else await img.stats();
    return info;
  } catch (e) {
    if (e instanceof Problem) throw e;
    fail('Invalid image. Expected a complete PNG, JPEG or WebP.');
  }
}
export async function readInputs(root: string, paths: string[], output?: string) {
  requireThat(paths.length >= 1 && paths.length <= 4, 'Pass one to four local project images.');
  let remaining = IMAGE_LIMIT;
  const files: FileInput[] = [];
  for (const p of paths) {
    const path = await inputPath(root, p);
    const file = await open(path, 'r');
    try {
      const original = await file.stat();
      const { size } = original;
      requireThat(size <= remaining, 'Combined inputs exceed 24 MiB.');
      const data = Buffer.alloc(size);
      const { bytesRead } = await file.read(data, 0, size, 0);
      requireThat(
        bytesRead === size && versionOf(await file.stat()) === versionOf(original),
        'Input changed while reading.',
      );
      const { mime, extension } = await inspectImage(data);
      const reference =
        output && dirname(path) === join(root, output) && mediaName(basename(path), 'image')
          ? { asset_id: assetReference(root, path, 'image').asset_id, version: versionOf(original) }
          : undefined;
      files.push({ data, mime, extension, reference });
      remaining -= size;
    } finally {
      await file.close();
    }
  }
  return files;
}
export function decode(text: string, limit: number) {
  const raw = text.replace(/^data:(?:image|audio|video)\/[a-z0-9+.-]+;base64,/i, '');
  requireThat(
    raw.length > 0 &&
      raw.length <= Math.ceil(limit / 3) * 4 &&
      raw.length % 4 === 0 &&
      /^[a-zA-Z0-9+/]+={0,2}$/.test(raw),
    'Invalid or oversized Base64 media.',
  );
  const buf = Buffer.from(raw, 'base64');
  requireThat(buf.length <= limit, 'Media exceeds the configured limit.');
  return buf;
}
/** Bounded container sniffing. No transcoding or execution of downloaded files. */
export async function inspectFile(path: string, kind: Medium, preview: boolean): Promise<FileInfo> {
  const { size } = await stat(path);
  if (kind === 'image') {
    requireThat(size <= IMAGE_LIMIT, 'Oversized image.');
    return inspectImage(await readFile(path), preview);
  }
  const file = await open(path, 'r');
  const buf = Buffer.alloc(Math.min(size, 65536));
  try {
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    requireThat(bytesRead === buf.length, 'Incomplete media stream.');
    return await inspectContainer(buf, file, size, kind);
  } finally {
    await file.close();
  }
}
async function inspectContainer(
  buf: Buffer,
  file: import('node:fs/promises').FileHandle,
  size: number,
  kind: Medium,
): Promise<FileInfo> {
  const at = (offset: number, value: string) =>
    buf.toString('latin1', offset, offset + value.length) === value;
  requireThat(size >= 12, 'Incomplete media stream.');
  if (kind === 'audio') {
    if (
      at(0, 'RIFF') &&
      at(8, 'WAVE') &&
      size >= 44 &&
      buf.readUInt32LE(4) + 8 <= size &&
      buf.includes('fmt ') &&
      buf.includes('data')
    )
      return { mime: 'audio/wav', extension: 'wav', ...wavDuration(buf) };
    if (at(0, 'fLaC') && size > 42) return { mime: 'audio/flac', extension: 'flac', ...flacDuration(buf) };
    if (at(0, 'OggS') && size > 27) return { mime: 'audio/ogg', extension: 'ogg' };
    const offset = at(0, 'ID3')
      ? 10 + Array.from(buf.subarray(6, 10)).reduce((s, x) => s * 128 + (x & 127), 0)
      : 0;
    if (offset + 4 < size) {
      const frame = Buffer.alloc(4);
      if (offset + 4 > buf.length) {
        await file.read(frame, 0, 4, offset);
      } else buf.copy(frame, 0, offset, offset + 4);
      const bits = frame.readUInt16BE(0);
      if ((bits & 0xfff6) === 0xfff0) return { mime: 'audio/aac', extension: 'aac' };
      if ((bits & 0xffe0) === 0xffe0 && (bits & 6) !== 0) return { mime: 'audio/mpeg', extension: 'mp3' };
    }
  }
  if (buf.readUInt32BE(0) === 0x1a45dfa3 && buf.includes('webm'))
    return { mime: `${kind}/webm`, extension: kind === 'audio' ? 'weba' : 'webm' };
  if (at(4, 'ftyp') && buf.readUInt32BE(0) >= 12 && buf.readUInt32BE(0) < size && size > 24) {
    const duration = await movieDuration(file, buf, size);
    const audioOnly = at(8, 'M4A ') || at(8, 'M4B ');
    if (kind === 'video' && !audioOnly)
      return at(8, 'qt  ')
        ? { mime: 'video/quicktime', extension: 'mov', ...duration }
        : { mime: 'video/mp4', extension: 'mp4', ...duration };
    if (kind === 'audio') return { mime: 'audio/mp4', extension: 'm4a', ...duration };
  }
  fail(`Invalid or unsupported ${kind} container. Check the API response format.`);
}
