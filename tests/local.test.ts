import { access, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, starter } from '../src/core/config.js';
import { authHeaders, checkSecret, setSecret } from '../src/core/credentials.js';
import { encodeJson, parseJson } from '../src/core/json.js';
import { inputPath, outputFolder, saveFile, temporary, workspace } from '../src/core/workspace.js';
import { decode, inspectFile, inspectImage, readInputs } from '../src/media/files.js';
import { makePng, sandbox, wav } from './support.js';

const asUri = (p: string) => pathToFileURL(p).href;
describe('project isolation', () => {
  it('follows live roots, refuses ambiguous or unavailable projects and has a read-only preflight', async () => {
    const { root, other, config } = await sandbox();
    const opts = { config, roots: [asUri(root)] };
    expect(await workspace('', opts)).toBe(root);
    await expect(workspace(other, opts)).rejects.toThrow(/outside/);
    await expect(workspace('', { ...opts, roots: [asUri(root), asUri(other)] })).rejects.toThrow(
      /Multiple/,
    );
    await expect(workspace(root, { ...opts, roots: ['https://remote.invalid'] })).rejects.toThrow(/roots/);
    for (const dir of [
      'relative',
      '//server/share',
      homedir(),
      dirname(config),
      parse(root).root,
      process.cwd(),
    ]) {
      await expect(workspace(dir, { config })).rejects.toThrow();
    }
    const out = await outputFolder(root, 'art_source/images', false);
    await expect(access(out)).rejects.toThrow();
    expect(await outputFolder(root, 'art_source/images', true)).toBe(out);
    expect(await readdir(out)).toEqual([]);
    await writeFile(join(root, 'blocked'), 'txt');
    for (const path of ['blocked', '../outside', '/outside', 'CON', 'a//b'])
      await expect(outputFolder(root, path, true)).rejects.toThrow();
  });
  it('finds a project marker when roots are absent', async () => {
    const { config, root } = await sandbox();
    const sub = join(root, 'sub');
    await mkdir(sub);
    await expect(workspace('', { cwd: sub, config })).rejects.toThrow();
    await writeFile(join(root, 'project.godot'), '');
    expect(await workspace('', { cwd: sub, config })).toBe(root);
  });
  it('denies linked directories and hidden or absolute inputs', async () => {
    const { root, other } = await sandbox();
    await symlink(other, join(root, 'linked'), 'junction');
    await writeFile(join(other, 'img.png'), await makePng());
    await expect(outputFolder(root, 'linked/sub', true)).rejects.toThrow();
    for (const path of [
      'linked/img.png',
      '../other/img.png',
      '/abs.png',
      'C:/img.png',
      '.env',
      'images/.hidden.jpg',
      'x.txt',
      'x:ads.png',
    ])
      await expect(inputPath(root, path)).rejects.toThrow();
    await expect(readInputs(root, [])).rejects.toThrow();
    await expect(readInputs(root, Array(5).fill('abs.png'))).rejects.toThrow();
  });
  it('publishes complete files without overwriting or exposing .part', async () => {
    const { root } = await sandbox();
    const a = await temporary(root);
    await writeFile(a, 'first');
    const path = await saveFile(root, a, 'name.png');
    expect(await readFile(path, 'utf8')).toBe('first');
    const b = await temporary(root);
    await writeFile(b, 'other');
    await expect(saveFile(root, b, 'name.png')).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('first');
    expect(await readdir(root)).toEqual(['name.png']);
    const c = await temporary(root);
    await expect(saveFile(root, c, '../name.png')).rejects.toThrow();
  });
});
describe('formats and thumbnails', () => {
  it('round-trips large inline payloads through the JSON worker', async () => {
    const data = { prompt: '画一个松果', encoded: 'a'.repeat(1200000) };
    const encoded = await encodeJson(data, true);
    expect(encoded.toString('utf8')).toBe(JSON.stringify(data));
    expect(await parseJson(encoded)).toEqual(data);
    await expect(parseJson(encoded.subarray(0, -1))).rejects.toThrow();
    const web = Buffer.from('1a45dfa3000000007765626d0000', 'hex');
    const { root } = await sandbox();
    const file = join(root, 'webm.part');
    await writeFile(file, web);
    expect(await inspectFile(file, 'audio', false)).toMatchObject({
      extension: 'weba',
      mime: 'audio/webm',
    });
    expect(await inspectFile(file, 'video', false)).toMatchObject({
      extension: 'webm',
      mime: 'video/webm',
    });
  });
  it('recognizes actual content and makes JPEG previews bounded to 896 px', async () => {
    const { root } = await sandbox();
    const image = await makePng(1024);
    await writeFile(join(root, 'a.jpeg'), image);
    const files = await readInputs(root, ['a.jpeg']);
    expect(files[0]?.mime).toBe('image/png');
    expect(files[0]?.data.equals(image)).toBe(true);
    const info = await inspectImage(image, true);
    expect(info.extension).toBe('png');
    expect(info.width).toBe(1024);
    expect(await sharp(Buffer.from(info.preview ?? '', 'base64')).metadata()).toMatchObject({
      width: 896,
      format: 'jpeg',
    });
    for (const data of [
      Buffer.from('bad'),
      image.subarray(0, 28),
      Buffer.alloc(0),
      await sharp(image).gif().toBuffer(),
    ])
      await expect(inspectImage(data, true)).rejects.toThrow();
  });
  it('keeps gallery previews proportional and reports the original dimensions after EXIF rotation', async () => {
    const rotated = await sharp({
      create: { width: 1800, height: 800, channels: 3, background: '#274a4f' },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const portrait = await inspectImage(rotated, 'thumbnail');
    expect(portrait).toMatchObject({ width: 800, height: 1800 });
    expect(await sharp(Buffer.from(portrait.preview ?? '', 'base64')).metadata()).toMatchObject({
      format: 'webp',
      width: 400,
      height: 900,
    });
    const wide = await inspectImage(
      await sharp({ create: { width: 2080, height: 640, channels: 4, background: '#0000' } })
        .png()
        .toBuffer(),
      'thumbnail',
    );
    expect(await sharp(Buffer.from(wide.preview ?? '', 'base64')).metadata()).toMatchObject({
      width: 520,
      height: 160,
      hasAlpha: true,
    });
  });
  it('strictly decodes allowed inline values and validates media types', async () => {
    const { root } = await sandbox();
    const audio = wav();
    const path = join(root, 'test.part');
    await writeFile(path, audio);
    expect(decode(`data:audio/wav;base64,${audio.toString('base64')}`, 5000)).toEqual(audio);
    for (const bad of ['@@@', 'a', 'A===', 'data:image/png;random,abcd', 'Zg==ZZ==', ''])
      expect(() => decode(bad, 5000)).toThrow();
    expect(() => decode('YWJj', 2)).toThrow();
    expect(await inspectFile(path, 'audio', false)).toMatchObject({ extension: 'wav', mime: 'audio/wav' });
    await expect(inspectFile(path, 'video', false)).rejects.toThrow();
    await expect(inspectFile(path, 'image', false)).rejects.toThrow();
    await writeFile(path, Buffer.from('<html>invalid server response</html>'));
    await expect(inspectFile(path, 'audio', false)).rejects.toThrow();
  });
});
describe('credentials', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('checks header values and only uses the selected source', async () => {
    const profile = parseConfig(starter('https://example.org', 'image')).profiles.default;
    if (!profile) throw Error('missing');
    for (const v of ['', null, 'secret\nvalue', 'x y', 'a'.repeat(4097)])
      expect(() => checkSecret(v)).toThrow();
    profile.auth.key_env = 'TEST_LOCAL_MEDIA_TOKEN';
    vi.stubEnv('TEST_LOCAL_MEDIA_TOKEN', 'abc');
    expect(await authHeaders('default', profile)).toEqual({ Authorization: 'Bearer abc' });
    profile.auth.type = 'header';
    expect(await authHeaders('default', profile)).toEqual({ 'X-API-Key': 'abc' });
    vi.stubEnv('TEST_LOCAL_MEDIA_TOKEN', undefined);
    await expect(authHeaders('default', profile)).rejects.toThrow(/key/i);
    await expect(setSecret('default', profile, 'secret')).rejects.toThrow();
    profile.auth.type = 'none';
    expect(await authHeaders('default', profile)).toEqual({});
  });
});
