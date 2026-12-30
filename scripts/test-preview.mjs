import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { outputFor, parseConfig } from '../dist/core/config.js';

// 本地生成的 32 × 24 纯色 WebM，4 帧 VP8。运行浏览器测试无需安装 FFmpeg。
const colorClip = Buffer.from(
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIKEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggETTbuMU6uEHFO7a1OsggH07AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiECfQAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhB3NZQDgkLCBILqBGJqBAlWwhFW5gQESVMNn0HNzzWPAi2PFiAAAAAAAAAABZ8iYRaOHRU5DT0RFUkSHi0xhdmMgbGlidnB4Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDowMi4wMDAwMDAwMDAAH0O2dUCG54EAo7yBAACA0AIAnQEqIAAYAABHCIWFiIWEiAICAnWqA/gCCCEpnnD++2iX/z0zXmD/Jz/9uR/tyP9uR/+2wgCjlYEB9ACxAQAFEKwAGAAYWC/0AAhwAKOVgQPoALEBAAUQrAAYABhYL/QACHAAo5WBBdwAsQEABRCsABgAGFgv9AAIcAAcU7trkbuPs4EAt4r3gQHxggFo8IED',
  'base64',
);
function silence(seconds) {
  const buffer = Buffer.alloc(44 + seconds * 16000);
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
  buffer.writeUInt32LE(buffer.length - 44, 40);
  return buffer;
}

export async function checkPlayback(page, root, config) {
  const cfg = parseConfig(config);
  const sound = silence(1200);
  const name = '20261230101010-bcdef012-abc-1';
  for (const [kind, ext, buffer] of [
    ['audio', 'wav', sound],
    ['video', 'webm', colorClip],
  ]) {
    const dir = join(root, outputFor(cfg, kind));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${name}.${ext}`), buffer);
  }
  const chunks = [];
  const watch = (response) => {
    if (!new URL(response.url()).pathname.startsWith('/api/play/') || response.request().method() !== 'GET')
      return;
    chunks.push({
      status: response.status(),
      range: response.request().headers().range,
      length: Number(response.headers()['content-length']),
    });
  };
  const close = async (url) => {
    const closed = page.waitForResponse((res) => res.url() === url && res.request().method() === 'DELETE');
    await page.getByRole('button', { name: '关闭预览' }).click();
    assert.equal((await closed).status(), 204);
  };
  page.on('response', watch);
  try {
    await page.getByRole('button', { name: '刷新工作区' }).click();
    const clip = page.getByText(`${name}.webm`, { exact: true });
    await clip.waitFor();
    // POST 仍在路上时关闭预览，随后返回的授权应立即撤销，不能再启动播放器。
    await page.route(
      '**/api/preview/video/*',
      async (route) => {
        await page.getByRole('button', { name: '关闭预览' }).click();
        await page.locator('.preview-dialog h2').waitFor({ state: 'detached' });
        await route.continue();
      },
      { times: 1 },
    );
    const [created, revoked] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/preview/video/') && res.request().method() === 'POST',
      ),
      page.waitForResponse(
        (res) => res.url().includes('/api/play/') && res.request().method() === 'DELETE',
      ),
      clip.click(),
    ]);
    assert.equal(new URL(revoked.url()).pathname, (await created.json()).url);
    assert.equal(revoked.status(), 204);
    assert.equal(chunks.length, 0);
    const startVideo = performance.now();
    await clip.click();
    const video = page.locator('.preview-dialog video');
    await video.waitFor();
    const videoUrl = await video.evaluate((player) => player.src);
    assert.match(videoUrl, /^http:\/\/127\.0\.0\.1:\d+\/api\/play\/[a-f0-9]{32}$/);
    await video.evaluate(async (player) => {
      player.muted = true;
      await player.play();
    });
    await page.waitForFunction(() => {
      const player = document.querySelector('.preview-dialog video');
      return (
        player?.videoWidth === 32 &&
        player.videoHeight === 24 &&
        player.readyState >= 2 &&
        player.currentTime > 0
      );
    });
    const videoMs = performance.now() - startVideo;
    assert.ok(chunks.some((chunk) => chunk.status === 206 && chunk.range));
    await close(videoUrl);
    chunks.length = 0;
    const startAudio = performance.now();
    await page.getByText(`${name}.wav`, { exact: true }).click();
    const audio = page.locator('.preview-dialog audio');
    await audio.waitFor();
    const audioUrl = await audio.evaluate((player) => player.src);
    assert.match(audioUrl, /\/api\/play\/[a-f0-9]{32}$/);
    await page.waitForFunction(() => document.querySelector('.preview-dialog audio')?.duration === 1200);
    const metadataMs = performance.now() - startAudio;
    const bytes = chunks.reduce((sum, c) => sum + c.length, 0);
    assert.ok(bytes > 0 && bytes < sound.length, JSON.stringify(chunks));
    assert.ok(chunks.every((chunk) => chunk.status === 206 && chunk.range));
    // 单声道 PCM 每秒 16000 字节，跨过首个 1 MiB 边界后应能连续播放。
    await audio.evaluate(async (player) => {
      player.muted = true;
      player.currentTime = 65.25;
      await player.play();
    });
    await page.waitForFunction(() => document.querySelector('.preview-dialog audio')?.currentTime > 66);
    await audio.evaluate((player) => {
      player.currentTime = 1150;
    });
    await page.waitForFunction(() => {
      const player = document.querySelector('.preview-dialog audio');
      return player && !player.seeking && player.currentTime > 1150.05;
    });
    assert.ok(
      chunks.some((c) => Number(c.range?.match(/^bytes=(\d+)-/)?.[1]) > sound.length * 0.8),
      JSON.stringify(chunks),
    );
    await audio.evaluate((player) => player.pause());
    await page.locator('.tag-editor input').fill('silent');
    await page.getByRole('button', { name: '保存标签' }).click();
    await page.getByText('标签已保存。', { exact: true }).waitFor();
    assert.equal(await audio.evaluate((player) => player.src), audioUrl);
    assert.ok(await audio.evaluate((player) => player.currentTime > 1150));
    await close(audioUrl);
    console.log(
      `PASS | local playback | video start ${Math.round(videoMs)}ms | audio metadata ${Math.round(metadataMs)}ms | before seek ≤ ${bytes}/${sound.length} bytes | native range seek + revoke`,
    );
  } finally {
    page.off('response', watch);
  }
}
