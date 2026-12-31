import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run with npm run test:package');
const base = await realpath(await mkdtemp(join(tmpdir(), 'media-mcp-pack-')));
const app = join(base, 'clean install');
const ws = join(base, 'Sample 工作区');
const config = join(base, 'settings', 'config.json');
const env = { ...process.env, MEDIA_API_CONFIG: config };
for (const key of Object.keys(env)) if (key.startsWith('MEDIA_API_WEBDAV_')) delete env[key];
const opts = { cwd: app, env, timeout: 180000, windowsHide: true };
let local;
try {
  await Promise.all([app, ws].map((d) => mkdir(d)));
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'smoke-test', private: true }));
  const packed = await run(
    process.execPath,
    [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', base],
    { env },
  );
  const [manifest] = JSON.parse(packed.stdout);
  for (const required of [
    'LICENSE',
    'CHANGELOG.md',
    'README.md',
    'README.en.md',
    'docs/config.schema.json',
    'docs/migration.md',
    'docs/providers.md',
    'docs/roadmap.md',
    'examples/mengma.json',
    'dist/tasks/worker.js',
    'dist/tasks/provenance.js',
    'dist/tasks/submissions.js',
    'dist/tasks/routes.js',
    'dist/media/identity.js',
    'dist/media/gallery.js',
    'dist/media/listing.js',
    'dist/tasks/workflow.js',
    'dist/console-image.js',
    'dist/console-preview.js',
    'dist/core/capabilities.js',
    'dist/core/json-worker.js',
    'dist/core/loopback.js',
    'dist/webdav-auto.js',
    'dist/core/webdav-secrets.js',
    'dist/web/index.html',
  ])
    assert.ok(
      manifest.files.some((f) => f.path === required),
      required,
    );
  for (const { path } of manifest.files)
    assert.match(
      path,
      /^(dist\/|examples\/|docs\/|LICENSE$|CHANGELOG\.md$|README(?:\.en)?\.md$|package\.json$)/,
    );
  await run(
    process.execPath,
    [
      npm,
      'install',
      '--prefer-offline',
      '--no-audit',
      '--no-fund',
      '--omit=dev',
      join(base, manifest.filename),
    ],
    opts,
  );
  const dir = join(app, 'node_modules', 'media-api-mcp-ts');
  const entry = join(dir, 'dist', 'cli.js');
  for (const folder of [app, dir]) {
    assert.ok(!existsSync(join(folder, 'node_modules', 'happy-dom')), 'DOM tests must remain dev-only');
  }
  const bin = join(
    app,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'media-api-mcp-ts.cmd' : 'media-api-mcp-ts',
  );
  assert.ok(existsSync(bin));
  // npm exec resolves the installed shim. Offline mode prevents it fetching a missing executable.
  assert.equal(
    (
      await run(process.execPath, [npm, 'exec', '--offline', '--', 'media-api-mcp-ts', '--version'], opts)
    ).stdout.trim(),
    manifest.version,
  );
  const cli = async (...args) => (await run(process.execPath, [entry, ...args], opts)).stdout.trim();
  assert.equal(await cli('--version'), manifest.version);
  assert.match(await cli('--help'), /pull \[--confirm-history <token>\]/);
  assert.equal(await cli('config-path'), config);
  assert.match(await cli('self-test'), /PASS .*20 tools.*image-to-image.*workflow restart.*recover_only/);
  assert.ok(!existsSync(config));
  const generated = JSON.parse(await cli('client-config', 'json'));
  assert.deepEqual(generated.mcpServers.media_api.args, [entry, 'serve']);
  const exampleNames = ['openai', 'gemini', 'flux', 'runway', 'elevenlabs', 'mengma'];
  await cli('init', '--preset', exampleNames.join(','));
  const copy = join(base, 'mengma.json');
  await cli('export-profile', '--profile', 'mengma', '--write', copy);
  const exported = JSON.parse(await readFile(copy, 'utf8'));
  assert.deepEqual(Object.keys(exported.profiles), ['mengma']);
  assert.ok(!('key_env' in exported.profiles.mengma.auth));
  await cli('worker', '--once', '--root', ws);
  const cfg = JSON.parse(await readFile(config, 'utf8'));
  assert.deepEqual(Object.keys(cfg.profiles), exampleNames);
  assert.equal(cfg.defaults.image_to_image, 'openai');
  for (const name of ['openai', 'gemini', 'flux']) assert.ok(cfg.profiles[name].images.from_image);
  for (const p of Object.values(cfg.profiles)) env[p.auth.key_env] = 'example-only';
  assert.equal((await cli('doctor')).split(' OK').length, 7);
  assert.deepEqual(
    JSON.parse(await cli('schema')),
    JSON.parse(await readFile(join(dir, 'docs', 'config.schema.json'), 'utf8')),
  );
  // A child owns the installed native libraries so Windows can remove them after exit.
  local = spawn(process.execPath, [entry, 'console', '--root', ws], {
    ...opts,
    timeout: 20000,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let address;
  const lines = createInterface({ input: local.stdout });
  for await (const line of lines) {
    if (line.startsWith('http://127.0.0.1:')) {
      address = new URL(line);
      break;
    }
  }
  assert.ok(address, 'Packaged console failed to start');
  const { origin, hash } = address;
  const page = await fetch(origin);
  assert.ok(page.ok);
  const assets = [...(await page.text()).matchAll(/(?:href|src)="(\/assets\/[^"\s]+)"/g)];
  assert.ok(assets.length >= 2);
  for (const [, src] of assets) {
    const asset = await fetch(origin + src);
    assert.ok(asset.ok && (await asset.text()).length > 0);
  }
  const r = await fetch(`${origin}/api/presets`, { headers: { Authorization: `Bearer ${hash.slice(1)}` } });
  assert.ok(r.ok);
  assert.deepEqual((await r.json()).profiles, cfg.profiles);
  const headers = { Authorization: `Bearer ${hash.slice(1)}` };
  const state = await (await fetch(`${origin}/api/state?paged=1`, { headers })).json();
  const activity = await (await fetch(`${origin}/api/activity`, { headers })).json();
  assert.match(state.revision, /^[a-f0-9]{64}$/);
  assert.equal(activity.revision, state.revision);
  assert.equal(activity.task_page.all_total, 0);
  const gallery = await (await fetch(`${origin}/api/files`, { headers })).json();
  assert.deepEqual(gallery.items, []);
} finally {
  if (local && local.exitCode === null && !local.signalCode) {
    const stopped = once(local, 'exit');
    local.kill();
    await stopped;
  }
  await rm(base, { recursive: true, force: true, maxRetries: 2 });
}
console.log(
  'PASS | packed npm install | CLI + stdio | six presets | config schema | console JS + CSS | cleanup',
);
