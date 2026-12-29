import type { FileHandle } from 'node:fs/promises';

function seconds(ticks: number, rate: number) {
  return rate && ticks > 0 && Number.isSafeInteger(ticks) ? { duration_seconds: ticks / rate } : {};
}

export function wavDuration(buf: Buffer) {
  const end = buf.readUInt32LE(4) + 8;
  let rate = 0;
  let align = 0;
  for (let i = 12; i + 8 <= Math.min(buf.length, end); ) {
    const type = buf.toString('latin1', i, i + 4);
    const length = buf.readUInt32LE(i + 4);
    i += 8;
    if (i + length > end) break;
    if (type === 'fmt ') {
      if (length < 16 || i + 16 > buf.length || ![1, 3].includes(buf.readUInt16LE(i))) break;
      rate = buf.readUInt32LE(i + 8);
      align = buf.readUInt16LE(i + 12);
      if (
        !align ||
        rate !== align * buf.readUInt32LE(i + 4) ||
        align * 8 !== buf.readUInt16LE(i + 2) * buf.readUInt16LE(i + 14)
      )
        break;
    }
    if (type === 'data') return align && length % align === 0 ? seconds(length, rate) : {};
    i += length + (length % 2);
  }
  return {};
}
export function flacDuration(buf: Buffer) {
  if ((buf.readUInt32BE(4) & 0x7fffffff) !== 34) return {};
  const packed = buf.readBigUInt64BE(18);
  return seconds(Number(packed & 0xfffffffffn), Number(packed >> 44n));
}

// Follow box lengths, including extended sizes. Never search the payload for magic strings.
export async function movieDuration(file: FileHandle, head: Buffer, size: number) {
  let end = size;
  let inside = false;
  for (let i = 0, count = 0; count < 64 && i + 8 <= end; count++) {
    const length = Math.min(end - i, 48);
    const buf = i + length <= head.length ? head.subarray(i, i + length) : Buffer.alloc(length);
    if (i + length > head.length && (await file.read(buf, 0, length, i)).bytesRead !== length) break;
    const type = buf.toString('latin1', 4, 8);
    const short = buf.readUInt32BE(0);
    const start = short === 1 ? 16 : 8;
    if (length < start) break;
    const bytes = short === 1 ? Number(buf.readBigUInt64BE(8)) : short || end - i;
    if (bytes < start || bytes > end - i) break;
    if (!inside && type === 'moov') {
      end = i + bytes;
      inside = true;
      i += start;
      continue;
    }
    if (inside && type === 'mvhd') {
      const version = buf[start];
      if ((version !== 0 && version !== 1) || bytes - start < (version ? 112 : 100)) break;
      const offset = start + (version ? 20 : 12);
      const rate = buf.readUInt32BE(offset);
      const ticks = version ? Number(buf.readBigUInt64BE(offset + 4)) : buf.readUInt32BE(offset + 4);
      if (!version && ticks === 0xffffffff) break;
      return seconds(ticks, rate);
    }
    i += bytes;
  }
  return {};
}
