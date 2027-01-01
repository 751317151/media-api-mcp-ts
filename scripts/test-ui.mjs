import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { consoleServer } from '../dist/console.js';
import { listenLoopback } from '../dist/core/loopback.js';
import { checkActivity } from './test-activity-ui.mjs';
import { checkConnection } from './test-connection-ui.mjs';
import { checkLibrary } from './test-library-ui.mjs';
import { checkProfiles } from './test-profiles-ui.mjs';
import { checkRestore } from './test-restore-ui.mjs';
import { checkRouting } from './test-routing-ui.mjs';
import { checkStdio } from './test-stdio-ui.mjs';
import { checkStudio } from './test-studio-ui.mjs';
import { checkUnlock } from './test-unlock-ui.mjs';
import { checkWebdavTabs } from './test-webdav-ui.mjs';
import { confirmHelpers, createDavMock, findBrowser } from './ui-support.mjs';

const executablePath = findBrowser();
const base = await realpath(await mkdtemp(join(tmpdir(), 'media-console-check-')));
const root = join(base, 'Studio 项目');
const config = join(base, 'settings', 'config.json');
const shots = process.env.MEDIA_TEST_SHOTS;
const calls = [];
const variations = [];
const referenceName = '20261228070000-01234567-abc-1.png';
const dummy = randomBytes(25).toString('hex');
process.env.MEDIA_UI_MOCK_ONLY = dummy;
process.env.MEDIA_API_TASK_KEY = randomBytes(32).toString('base64');
const catalog = { mode: 'normal', pending: Promise.withResolvers() };
const slowUpload = Promise.withResolvers();
const finishUpload = Promise.withResolvers();
// 本地模拟 WebDAV：供控制台推送/拉取与冲突处理界面测试使用。
const dav = createDavMock();
const davState = dav.state;
const provider = createServer(async (req, res) => {
  calls.push(`${req.method} ${req.url}`);
  if (req.headers['x-ui-test'] !== dummy) return res.writeHead(403).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'GET' && req.url === '/v1/models') {
    if (catalog.mode === 'empty') return res.end('{"data":[]}');
    if (catalog.mode === 'delay') {
      catalog.pending.resolve(res);
      return;
    }
    if (catalog.mode === 'error') return res.writeHead(524).end('private-error');
    return res.end(
      JSON.stringify({
        data: [
          'bridge-test',
          'alternative-a',
          'alternative-b',
          'video-studio-2',
          'speech-pro',
          'image-photo-v3',
          `vendor/long-model-id-${'a'.repeat(75)}`,
          'bridge-test',
        ].map((id) => ({ id })),
      }),
    );
  }
  if (req.method === 'POST' && req.url === '/v1/images/generations') {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.model !== 'bridge-test' || body.prompt !== 'form integration') return res.writeHead(422).end();
    return res.end(JSON.stringify({ task: { ref: 'bridge' } }));
  }
  if (req.method === 'POST' && req.url === '/v1/variations') {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    variations.push(body);
    if (body.prompt === 'slow upload') {
      slowUpload.resolve();
      await finishUpload.promise;
    }
    if (body.prompt === 'mock timeout') return res.writeHead(524).end('private-error');
    const png = await readFile(join(root, 'art_source', 'images', referenceName));
    if (body.model !== 'image-photo-v3' || !body.sources?.length) return res.writeHead(422).end();
    return res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  }
  if (req.method === 'GET' && req.url === '/v1/jobs/bridge') {
    const png = await readFile(join(root, 'art_source', 'images', '20261228070000-01234567-abc-1.png'));
    return res.end(JSON.stringify({ state: 'done', output: { png: png.toString('base64') } }));
  }
  res.writeHead(404).end();
});
let browser;
let mock;
try {
  // Packaging may rebuild dist/web while the browser is still using this bundle.
  const assets = join(base, 'web');
  await build({ build: { outDir: assets }, logLevel: 'error' });
  await mkdir(root);
  await listenLoopback(provider);
  await dav.listen();
  for (const key of Object.keys(process.env))
    if (key.startsWith('MEDIA_API_WEBDAV_')) delete process.env[key];

  mock = await consoleServer(root, 0, config, assets);
  browser = await chromium.launch({ headless: true, executablePath });
  // 前半段按中文文案定位控件，避免 CI 浏览器的系统语言影响断言。
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1366, height: 940 } });
  context.setDefaultTimeout(7000);
  const errors = [];
  context.on('page', (tab) => tab.on('pageerror', (e) => errors.push(e.message)));
  const page = await context.newPage();
  const origin = new URL(mock.url).origin;
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('Unexpected external request');
    return route.abort();
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const { confirmBox, answerConfirm } = confirmHelpers(page);
  const openStudio = async () => {
    await button('接口配置').click();
    await button('测试接口').click();
    await page.getByLabel('测试能力', { exact: true }).selectOption('image_to_image');
  };
  const capture = async (name, fullPage = true) => {
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `Page overflows: ${name}`,
    );
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `${name}.png`), fullPage });
    }
  };
  let davReads = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/webdav')) davReads++;
  });
  await page.goto(mock.url);
  await page.getByText('还没有接口配置。', { exact: false }).waitFor();
  assert.equal(page.url(), `${origin}/`);
  await page.goto('about:blank');
  await page.goto(`${mock.url}/studio`);
  await page.getByRole('heading', { name: '接口配置', exact: true }).waitFor();
  assert.equal(await page.getByRole('navigation').getByRole('button').count(), 5);
  assert.equal(await button('测试接口').getAttribute('aria-pressed'), 'true');
  assert.equal(page.url(), `${origin}/`);
  assert.ok(await button('检查并测试').isDisabled());
  await capture('studio-empty');
  await button('去配置接口').click();
  await button('能力总览').click();
  await button('编辑接口配置').click();
  await page.getByRole('heading', { name: '添加接口' }).waitFor();
  const system = async (section) => {
    await button('系统设置').click();
    await page.getByRole('heading', { name: '系统设置', level: 1 }).waitFor();
    await button(section).click();
  };
  await system('通用设置');
  await button('去配置接口').click();
  await page.getByRole('heading', { name: '添加接口' }).waitFor();
  assert.equal(davReads, 0);
  await system('WebDAV 同步');
  const field = (name) => page.getByLabel(name, { exact: true });
  const ability = (name) =>
    page.getByRole('group', { name: '媒体能力' }).getByRole('button', { name, exact: true });
  const readConfig = async () => JSON.parse(await readFile(config, 'utf8'));
  const loadedAssets = () => page.locator('.library-list[aria-busy="false"]').waitFor();
  const ui = {
    page,
    root,
    config,
    calls,
    button,
    field,
    ability,
    openStudio,
    system,
    capture,
    readConfig,
    loadedAssets,
    answerConfirm,
    confirmBox,
  };
  const { davUrl, davTarget, davUrlInput, davPassword } = await checkConnection(ui, { dav });
  await checkProfiles(ui, { base, dummy });
  await checkRestore(ui, { davState, davTarget });
  const { output, name } = await checkRouting(ui, { referenceName, provider, catalog, dummy });
  await checkStdio(ui, { base, dummy, output, name });
  const { savedName, requestId, confirm, running } = await checkStudio(ui, {
    output,
    name,
    variations,
    slowUpload,
    finishUpload,
    mock,
  });
  const tailName = await checkLibrary(ui, { output, name, savedName, url: mock.url });
  await checkActivity(ui, { davState, requestId, confirm, running });
  await button('接口配置').click();
  // 界面语言切换：英文文案生效、写入本地存储并在刷新后保持，且可切回中文。
  await button('切换界面语言').click();
  await page.getByRole('heading', { name: 'Profile configuration', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
  assert.equal(await page.title(), 'Media API MCP · Local console');
  assert.equal(await page.evaluate(() => localStorage.getItem('media-console-locale')), 'en');
  await page.reload();
  await page.getByRole('heading', { name: 'Media capability overview', exact: true }).waitFor();
  assert.equal(
    await page.getByRole('navigation').getByRole('button').first().innerText(),
    'Capability overview',
  );
  await button('System settings').click();
  await button('WebDAV sync').click();
  await page.getByLabel('WebDAV URL', { exact: true }).waitFor();
  assert.ok(!(await page.getByRole('checkbox', { name: 'Automatic sync' }).isChecked()));
  assert.ok(!(await page.getByRole('checkbox', { name: 'Sync encrypted API keys' }).isChecked()));
  assert.ok(await button('Sync now').isEnabled());
  await page.getByText('Last sync', { exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('webdav-mobile-en');
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('Capability overview').click();
  await page.getByRole('button', { name: 'Switch interface language' }).click();
  await page.getByRole('heading', { name: '媒体能力总览', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('media-console-locale')), 'zh');
  // 主题切换：依次在跟随系统、浅色和深色之间切换，写入本地存储并在刷新后保持。
  await page.getByRole('button', { name: '切换主题' }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
  assert.equal(await page.evaluate(() => localStorage.getItem('media-console-theme')), 'light');
  await page.getByRole('button', { name: '切换主题' }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('media-console-theme')), 'dark');
  await capture('theme-dark');
  await page.reload();
  await page.getByRole('heading', { name: '媒体能力总览', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.getByRole('button', { name: '切换主题' }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem('media-console-theme')), 'system');
  await checkWebdavTabs({ page, context, url: mock.url, config, davState, tailName, capture });
  await checkUnlock({ context, base, root, assets, shots });
  // 环境变量配置只读，进入普通设置页不请求远端。
  process.env.MEDIA_API_WEBDAV_URL = davUrl;
  process.env.MEDIA_API_WEBDAV_PATH = 'ui-config.json';
  process.env.MEDIA_API_WEBDAV_USER = 'private-dav-name';
  process.env.MEDIA_API_WEBDAV_PASSWORD = 'private-dav-value';
  await page.goto('about:blank');
  const davReadsBefore = davReads;
  await page.goto(`${mock.url}/settings`);
  await page.getByRole('heading', { level: 1, name: '系统设置' }).waitFor();
  assert.equal(page.url(), `${origin}/`);
  assert.equal(davReads, davReadsBefore);
  await button('WebDAV 同步').click();
  await page.getByText('环境变量 · 只读').waitFor();
  assert.ok(await davUrlInput.isDisabled());
  assert.equal(await davPassword.count(), 0);
  assert.equal(await button('保存 WebDAV 设置').count(), 0);
  assert.equal(await button('清除连接').count(), 0);
  assert.doesNotMatch(await page.content(), /private-dav-(name|value)/);
  assert.deepEqual(errors, []);
  console.log(
    'PASS | image-to-image via MCP and UI | reordering and reuse | confirmation | no retry after 524 | single upload across reloads | model selection | routing + polling | local mock | configuration and conflicts | WebDAV sync | backup restore | library paging and batch tags | desktop + mobile',
  );
} catch (error) {
  // Actions 摘要只标注测试位置和错误类别，避免把请求内容或页面文本带入注解。
  if (process.env.GITHUB_ACTIONS === 'true') {
    const frame = error?.stack?.match(
      /[/\\]scripts[/\\](test-ui|test-preview|test-[a-z-]+-ui|ui-support)\.mjs:(\d+):(\d+)/,
    );
    if (frame) {
      const [, script, line, col] = frame;
      const type = ['AssertionError', 'TimeoutError'].includes(error.name) ? error.name : 'Error';
      console.error(`::error file=scripts/${script}.mjs,line=${line},col=${col}::UI ${type}`);
    }
  }
  throw error;
} finally {
  finishUpload.resolve();
  dav.close();
  provider.closeAllConnections();
  provider.close();
  await browser?.close();
  mock?.server.closeAllConnections();
  mock?.server.close();
  await rm(base, { recursive: true, force: true, maxRetries: 4 });
}
