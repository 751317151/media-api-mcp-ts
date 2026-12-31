import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { build } from 'vite';
import { consoleServer } from '../dist/console.js';
import { receiptRoutes } from '../dist/tasks/routes.js';
import { TaskStore } from '../dist/tasks/store.js';
import { checkPlayback } from './test-preview.mjs';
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
let catalogMode = 'normal';
const pendingModels = Promise.withResolvers();
const slowUpload = Promise.withResolvers();
const finishUpload = Promise.withResolvers();
async function waitForMock({ promise }, event) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 12_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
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
    if (catalogMode === 'empty') return res.end('{"data":[]}');
    if (catalogMode === 'delay') {
      pendingModels.resolve(res);
      return;
    }
    if (catalogMode === 'error') return res.writeHead(524).end('private-error');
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
  await new Promise((resolve, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', resolve);
  });
  await dav.listen();
  for (const key of Object.keys(process.env))
    if (key.startsWith('MEDIA_API_WEBDAV_')) delete process.env[key];

  mock = await consoleServer(root, 0, config, assets);
  browser = await chromium.launch({ headless: true, executablePath });
  // 前半段按中文文案定位控件，避免 CI 浏览器的系统语言影响断言。
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1366, height: 940 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const origin = new URL(mock.url).origin;
  await page.route('**/*', (route) => {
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
  const capture = async (name) => {
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `Page overflows: ${name}`,
    );
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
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
  const davUrl = `http://127.0.0.1:${dav.server.address().port}`;
  const davTarget = `${davUrl}/ui-config.json`;
  const davUrlInput = page.getByLabel('WebDAV 地址', { exact: true });
  const davPath = page.getByLabel('远端文件路径', { exact: true });
  const davUser = page.getByLabel('WebDAV 用户名', { exact: true });
  const davPassword = page.getByLabel('WebDAV 密码', { exact: true });
  const autoPull = page.getByRole('checkbox', { name: '自动拉取' });
  const autoPush = page.getByRole('checkbox', { name: '自动推送' });
  const autoInterval = page.getByLabel('检查间隔（分钟）', { exact: true });
  await davUrlInput.waitFor();
  assert.ok(await autoPull.isChecked());
  assert.ok(await autoPush.isChecked());
  assert.equal(await autoInterval.inputValue(), '5');
  assert.equal(await davPath.inputValue(), 'media-api-mcp-ts-config.json');
  assert.equal(await davPassword.getAttribute('type'), 'password');
  await davUrlInput.fill(davUrl);
  await davUser.fill('demo');
  await davPassword.fill('test-only');
  await davPath.fill('../bad');
  await button('通用设置').click();
  await button('WebDAV 同步').click();
  assert.equal(await davPassword.inputValue(), 'test-only');
  assert.ok(
    await page.evaluate(
      () => ![localStorage, sessionStorage].some((store) => JSON.stringify(store).includes('test-only')),
    ),
  );
  await button('测试连接').click();
  await page.getByRole('alert').filter({ hasText: '路径无效' }).waitFor();
  await davUser.fill('');
  await davPassword.fill('');
  await davPath.fill('ui-config.json');
  await button('测试连接').click();
  await page.getByRole('status').filter({ hasText: '未找到远端文件' }).waitFor();
  assert.ok(!existsSync(config));
  assert.ok(!existsSync(`${config}.webdav-settings.json`));
  await button('保存 WebDAV 设置').click();
  await page.getByText(davTarget, { exact: true }).waitFor();
  assert.ok(!existsSync(config));
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('webdav-mobile');
  assert.equal(await button('上传到 WebDAV').isDisabled(), true);
  await button('清除连接').click();
  await answerConfirm('清除连接', false);
  assert.equal(await davUrlInput.inputValue(), davUrl);
  await button('清除连接').click();
  await answerConfirm('清除连接');
  await page.getByText('已清除本机 WebDAV 连接。', { exact: true }).waitFor();
  assert.equal(await davUrlInput.inputValue(), '');
  await davUrlInput.fill(davUrl);
  await davPath.fill('ui-config.json');
  await autoInterval.fill('0');
  await button('保存 WebDAV 设置').click();
  assert.ok(await autoInterval.evaluate((input) => input.validity.rangeUnderflow));
  assert.ok(!existsSync(`${config}.webdav-settings.json`));
  await autoInterval.fill('2');
  await autoPush.uncheck();
  await autoPull.uncheck();
  await button('保存 WebDAV 设置').click();
  await page.getByText(davTarget, { exact: true }).waitFor();
  await page.setViewportSize({ width: 1366, height: 940 });
  await page.reload();
  await system('WebDAV 同步');
  await page.getByText(davTarget, { exact: true }).waitFor();
  assert.equal(await davPath.inputValue(), 'ui-config.json');
  assert.equal(await davPassword.inputValue(), '');
  assert.equal(await autoInterval.inputValue(), '2');
  assert.ok(!(await autoPull.isChecked()));
  assert.ok(!(await autoPush.isChecked()));
  await davPath.fill('next.json');
  assert.ok(await button('从 WebDAV 拉取').isDisabled());
  await button('刷新 WebDAV 状态').click();
  await answerConfirm('放弃修改', false);
  assert.equal(await davPath.inputValue(), 'next.json');
  await button('还原连接').click();
  assert.equal(await davPath.inputValue(), 'ui-config.json');
  await button('接口配置').click();
  assert.equal(await button('上传到 WebDAV').count(), 0);
  assert.equal(await button('默认路由').count(), 0);

  const field = (name) => page.getByLabel(name, { exact: true });
  const template = field('接口模板');
  const ability = (name) =>
    page.getByRole('group', { name: '媒体能力' }).getByRole('button', { name, exact: true });
  assert.equal(await page.getByRole('textbox', { name: '完整配置 JSON' }).count(), 0);
  await capture('new-provider');
  await template.selectOption('mengma');
  assert.equal(await field('API 基础地址').inputValue(), 'https://mengmaai.pro/v1');
  assert.equal(await field('图生图请求路径').inputValue(), 'images/generations');
  await template.selectOption('custom');
  await page.locator('.curl-import summary').click();
  const curl = field('cURL 请求示例');
  await curl.fill(
    `curl https://api.example.test/v1/images/generations -H "Authorization: Bearer ${dummy}" -d invalid`,
  );
  await button('解析示例').click();
  await page.getByRole('alert').filter({ hasText: 'JSON' }).waitFor();
  assert.equal(await curl.inputValue(), '');
  assert.ok(!(await page.content()).includes(dummy));
  await field('默认模型 ID').fill('keep-me');
  await field('API Key').fill('temporary');
  await curl.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, `curl https://api.example.test/v1/images/generations -H "Authorization: Bearer ${dummy}" -d '{"model":"demo-image","prompt":"discard-me","size":"1024x1024","n":1}'`);
  await page.getByText('模型 demo-image', { exact: true }).waitFor();
  assert.doesNotMatch(await page.content(), new RegExp(`discard-me|${dummy}`));
  const reference = field('同一路径也支持图生图（multipart）');
  assert.ok(!(await reference.isChecked()));
  await reference.check();
  await capture('curl-preview');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('curl-preview-mobile');
  await button('填入表单').click();
  await answerConfirm('放弃修改', false);
  assert.equal(await field('默认模型 ID').inputValue(), 'keep-me');
  assert.equal(await field('API Key').inputValue(), 'temporary');
  await button('填入表单').click();
  await answerConfirm('放弃修改');
  assert.equal(await field('默认模型 ID').inputValue(), 'demo-image');
  assert.equal(await field('API 基础地址').inputValue(), 'https://api.example.test/v1');
  assert.equal(await field('API Key').inputValue(), '');
  assert.equal(await field('图生图请求路径').inputValue(), 'images/generations');
  assert.equal(await field('文生图请求路径').inputValue(), 'images/generations');
  assert.equal(await field('最多参考图数').inputValue(), '1');
  assert.ok(!existsSync(config));
  assert.deepEqual(calls, []);
  await capture('curl-applied-mobile');
  await page.setViewportSize({ width: 1366, height: 940 });
  await button('重置').click();
  await answerConfirm('放弃修改');
  await template.selectOption('gemini');
  assert.match(await field('API 基础地址').inputValue(), /googleapis/);
  assert.equal(await field('最多参考图数').inputValue(), '4');
  await field('最多参考图数').selectOption('2');
  await page.getByText('JSON · 自定义图片模板 · 最多 2 张参考图', { exact: true }).waitFor();
  assert.equal(await field('请求头名称').inputValue(), 'x-goog-api-key');
  assert.equal(await field('API Key').getAttribute('type'), 'password');
  await template.selectOption('custom');
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /未保存/);
  await answerConfirm('放弃修改');
  assert.equal(await template.inputValue(), 'custom');
  await field('接口名称').fill('my_api');
  await field('默认模型 ID').fill('image-pro');
  await field('API 基础地址').fill('http://example.test/v1');
  await button('保存接口').click();
  await page.getByRole('alert').filter({ hasText: '地址' }).waitFor();
  assert.ok(!existsSync(config));
  await field('API 基础地址').fill('https://api.example.test/v1');
  await field('凭据来源').selectOption('env');
  await field('环境变量名').fill('TEST_STUDIO_MEDIA_KEY');
  await ability('图片编辑').click();
  await page.getByText('https://api.example.test/v1/images/generations', { exact: true }).waitFor();
  await capture('custom-provider');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('custom-mobile');
  await page.setViewportSize({ width: 1366, height: 940 });
  await button('保存接口').click();
  await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
  const readConfig = async () => JSON.parse(await readFile(config, 'utf8'));
  assert.equal((await readConfig()).profiles.my_api.auth.key_env, 'TEST_STUDIO_MEDIA_KEY');
  assert.equal((await readConfig()).profiles.my_api.images.edit.transport, 'multipart');
  await button('添加接口').click();
  await template.selectOption('runway');
  const video = page.getByRole('region', { name: '文生视频参数' });
  await video.locator('summary').click();
  const idempotency = video.getByLabel('生成请求幂等头');
  assert.equal(await idempotency.inputValue(), '');
  await idempotency.selectOption('Idempotency-Key');
  const polling = video.getByRole('checkbox', { name: '异步轮询' });
  await polling.uncheck();
  await polling.check();
  assert.equal(await video.getByLabel('轮询路径').inputValue(), 'tasks/{id}');
  await video.locator('summary').click();
  await field('认证方式').selectOption('none');
  await field('默认模型 ID').fill('video-test');
  await button('保存接口').click();
  await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
  const both = await readConfig();
  assert.equal(both.profiles.runway.videos.generate.poll.path, 'tasks/{id}');
  assert.equal(both.profiles.runway.model, 'video-test');
  assert.equal(both.profiles.runway.videos.generate.idempotency_header, 'Idempotency-Key');
  await capture('saved-provider');
  await button('编辑 my_api').click();
  await button('测试此接口').click();
  await field('测试能力').waitFor();
  assert.equal(await field('测试能力').locator('option[value="video"]').count(), 0);
  assert.equal(JSON.parse(await field('接口与模型').inputValue())[0], 'my_api');
  await field('提示词').fill('scoped test draft');
  await button('表单配置').click();
  await button('编辑 runway').click();
  await button('测试此接口').click();
  assert.equal(JSON.parse(await field('接口与模型').inputValue())[0], 'runway');
  assert.equal(await field('提示词').inputValue(), '');
  await button('表单配置').click();
  await button('编辑 my_api').click();
  await button('测试此接口').click();
  assert.equal(await field('提示词').inputValue(), 'scoped test draft');
  await button('表单配置').click();
  await button('接口 JSON').click();
  const currentProfile = field('当前接口 JSON');
  assert.deepEqual(JSON.parse(await currentProfile.inputValue()), both.profiles.my_api);
  await currentProfile.fill('{');
  await button('保存接口').click();
  await page.getByRole('alert').filter({ hasText: 'JSON 格式有误' }).waitFor();
  await currentProfile.fill(
    JSON.stringify({ ...both.profiles.my_api, base_url: 'https://changed.example/v1' }),
  );
  await button('保存接口').click();
  await answerConfirm('确认更改', false);
  assert.deepEqual(await readConfig(), both);
  both.profiles.my_api.timeout = 125;
  await currentProfile.fill(JSON.stringify(both.profiles.my_api));
  await button('保存接口').click();
  await page.getByRole('status').filter({ hasText: '已保存 my_api' }).waitFor();
  assert.deepEqual(await readConfig(), both);
  await button('编辑 my_api').click();
  await field('默认模型 ID').fill('pending');
  await system('通用设置');
  await field('视频目录').fill('generated/video');
  await field('音频目录').fill('generated/audio');
  await button('默认路由').click();
  await field('全局默认接口').selectOption('runway');
  await button('保存路由').click();
  await page.getByRole('status').filter({ hasText: '默认路由已保存' }).waitFor();
  both.default = 'runway';
  assert.deepEqual(await readConfig(), both);
  await button('通用设置').click();
  assert.equal(await field('音频目录').inputValue(), 'generated/audio');
  await button('保存设置').click();
  await page.getByRole('status').filter({ hasText: '系统设置已保存' }).waitFor();
  both.outputs = { video: 'generated/video', audio: 'generated/audio' };
  assert.deepEqual(await readConfig(), both);
  await button('接口配置').click();
  assert.equal(await field('默认模型 ID').inputValue(), 'pending');
  assert.equal(await button('保存接口').isEnabled(), true);
  await button('测试接口').click();
  await button('表单配置').click();
  assert.equal(await field('默认模型 ID').inputValue(), 'pending');
  await button('能力总览').click();
  await button('接口配置').click();
  assert.equal(await field('默认模型 ID').inputValue(), 'pending');
  await button('接口 JSON').click();
  await answerConfirm('放弃修改', false);
  assert.equal(await field('默认模型 ID').inputValue(), 'pending');
  const externalForm = { ...both, history_days: 16 };
  await writeFile(config, JSON.stringify(externalForm));
  await button('保存接口').click();
  await page.getByRole('alert').filter({ hasText: '其他进程' }).waitFor();
  assert.deepEqual(await readConfig(), externalForm);
  await button('刷新工作区').click();
  await page.getByText('草稿已保留', { exact: false }).waitFor();
  await button('还原当前配置').click();
  await answerConfirm('放弃修改');
  await button('编辑 runway').click();
  await button('删除接口').click();
  await answerConfirm('删除接口');
  await page.getByText('已删除 runway', { exact: false }).waitFor();
  assert.deepEqual(Object.keys((await readConfig()).profiles), ['my_api']);
  // 删除最后一个接口不会删除其他项目的历史，重建配置也要确认新的保留期。
  const priorStore = new TaskStore(config);
  try {
    priorStore.record(
      join(base, 'previous'),
      { profile: 'my_api', action: 'image', count: 1, status: 'completed' },
      16,
    );
  } finally {
    priorStore.close();
  }
  await button('删除接口').click();
  await answerConfirm('删除接口');
  await page.getByText('已删除 my_api', { exact: false }).waitFor();
  assert.ok(!existsSync(config));
  await system('高级 JSON');
  const editor = page.locator('#config-json');
  const chooser = page.getByRole('combobox', { name: '服务商预设' });
  await chooser.selectOption('runway');
  await button('添加到草稿').click();
  await page.getByText('已添加 runway', { exact: false }).waitFor();
  await chooser.selectOption('elevenlabs');
  await button('添加到草稿').click();
  await page.getByText('已添加 elevenlabs', { exact: false }).waitFor();
  const combined = JSON.parse(await editor.inputValue());
  assert.equal(combined.default, 'runway');
  assert.deepEqual(Object.keys(combined.profiles), ['runway', 'elevenlabs']);
  await button('添加到草稿').click();
  await page.getByRole('alert').filter({ hasText: '已存在' }).waitFor();
  assert.deepEqual(JSON.parse(await editor.inputValue()), combined);
  assert.ok(!existsSync(config));
  await button('载入示例').click();
  await answerConfirm('载入示例');
  const example = JSON.parse(await editor.inputValue());
  await editor.fill('{');
  await button('校验并保存').click();
  await page.getByRole('alert').filter({ hasText: 'JSON 格式有误' }).waitFor();
  assert.ok(!existsSync(config));
  await editor.fill(JSON.stringify(example));
  await button('校验并保存').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /该配置下所有项目中超过 30 天/);
  await answerConfirm('保存并确认清理', false);
  assert.ok(!existsSync(config));
  assert.deepEqual(JSON.parse(await editor.inputValue()), example);
  await button('校验并保存').click();
  await answerConfirm('保存并确认清理');
  await page.getByText('配置已保存。', { exact: false }).waitFor();
  await capture('config');
  await page.reload();
  await page.locator('tbody tr').nth(7).waitFor();
  assert.equal(await page.locator('tbody tr').count(), 8);
  await capture('overview');
  const group = page.getByRole('group', { name: '按媒体能力筛选' });
  for (const [index, count] of [3, 2, 3].entries()) {
    const tab = group.getByRole('button').nth(index);
    await tab.click();
    assert.equal(await page.locator('tbody tr').count(), count);
    await tab.click();
  }
  await system('高级 JSON');

  const draft = { ...example, history_days: 8 };
  await editor.fill(JSON.stringify(draft));
  await button('接口配置').click();
  await button('测试接口').click();
  // 测试界面按需加载，先等待能力选择框出现再统计选项。
  await field('测试能力').waitFor();
  assert.equal(await field('测试能力').locator('option').count(), 8);
  for (const a of ['image', 'edit', 'image_video', 'video', 'speech', 'music', 'audio']) {
    await field('测试能力').selectOption(a);
    assert.equal(await field('选择本机参考图').count(), ['edit', 'image_video'].includes(a) ? 1 : 0);
    assert.equal(await field('朗读文本').count(), a === 'speech' ? 1 : 0);
    if (a === 'image_video') await capture('test-video');
  }
  await system('高级 JSON');
  assert.deepEqual(JSON.parse(await editor.inputValue()), draft);
  await button('任务与用量').click();
  await page.getByText('暂无待恢复任务。').waitFor();
  await system('高级 JSON');
  assert.deepEqual(JSON.parse(await editor.inputValue()), draft);
  const external = { ...example, history_days: 45 };
  await writeFile(config, JSON.stringify(external));
  await button('校验并保存').click();
  await answerConfirm('保存并确认清理');
  await page.getByRole('alert').filter({ hasText: '其他进程' }).waitFor();
  await button('刷新工作区').click();
  await page.getByText('草稿已保留', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(await editor.inputValue()), draft);
  await button('还原当前配置').click();
  await answerConfirm('还原当前配置');
  assert.deepEqual(JSON.parse(await editor.inputValue()), external);
  await editor.fill(JSON.stringify(draft));
  await button('校验并保存').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /从 45 天改为 8 天/);
  await answerConfirm('保存并确认清理');
  await page.getByText('配置已保存。', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(await readFile(`${config}.bak`, 'utf8')), external);
  // 备份恢复：把上一份备份换回当前配置，当前配置保存为新的 .bak，并可再次恢复。
  const waitEditorJson = (expected) =>
    page.waitForFunction((want) => {
      const area = document.querySelector('#config-json');
      try {
        return !!area && JSON.stringify(JSON.parse(area.value)) === want;
      } catch {
        return false;
      }
    }, JSON.stringify(expected));
  await button('备份与恢复').click();
  await button('恢复上一份备份').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /从 8 天改为 45 天/);
  const oldBackup = await readFile(`${config}.bak`, 'utf8');
  const switched = JSON.stringify({ ...external, history_days: 0 });
  await writeFile(`${config}.bak`, switched);
  await answerConfirm('恢复备份');
  await page.getByRole('alert').filter({ hasText: '刷新后重试' }).waitFor();
  assert.deepEqual(await readConfig(), draft);
  assert.equal(await readFile(`${config}.bak`, 'utf8'), switched);
  await writeFile(`${config}.bak`, oldBackup);
  await button('恢复上一份备份').click();
  await answerConfirm('恢复备份');
  await waitEditorJson(external);
  await page.getByText('已从备份恢复配置。', { exact: true }).waitFor();
  assert.deepEqual(await readConfig(), external);
  assert.deepEqual(JSON.parse(await readFile(`${config}.bak`, 'utf8')), draft);

  await button('恢复上一份备份').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /所有项目中超过 8 天/);
  await answerConfirm('恢复并确认清理', false);
  assert.deepEqual(await readConfig(), external);
  await button('恢复上一份备份').click();
  await answerConfirm('恢复并确认清理');
  await page.getByText('已从备份恢复配置。', { exact: true }).waitFor();
  await button('高级 JSON').click();
  await waitEditorJson(draft);
  assert.deepEqual(await readConfig(), draft);
  assert.deepEqual(JSON.parse(await readFile(`${config}.bak`, 'utf8')), external);
  // WebDAV 同步：上传、远端冲突确认强制上传、拉取覆盖本地并保留 .bak。
  await button('WebDAV 同步').click();
  await page.getByText(davTarget, { exact: true }).waitFor();
  await page.getByText('远端还没有配置文件。', { exact: false }).waitFor();
  const unsavedJson = JSON.stringify({ ...draft, history_days: 19 });
  await button('高级 JSON').click();
  await editor.fill(JSON.stringify({ ...draft, history_days: 18 }));
  await button('WebDAV 同步').click();
  const pendingDav = Promise.withResolvers();
  const finishDav = Promise.withResolvers();
  davState.beforePut = async () => {
    pendingDav.resolve();
    await finishDav.promise;
  };
  try {
    await button('上传到 WebDAV').click();
    await answerConfirm('上传');
    await waitForMock(pendingDav, 'WebDAV upload');
    await button('高级 JSON').click();
    await editor.fill(unsavedJson);
    await button('WebDAV 同步').click();
  } finally {
    finishDav.resolve();
    delete davState.beforePut;
  }
  await page.locator('.webdav-panel').getByText('已上传配置到 WebDAV。', { exact: true }).waitFor();
  assert.deepEqual(JSON.parse(davState.text), draft);
  await page.getByText('已与远端同步。', { exact: false }).waitFor();
  await page.getByText('上次同步', { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), unsavedJson);
  const remoteConfig = { ...example, history_days: 31 };
  davState.text = JSON.stringify(remoteConfig);
  davState.etag = '"ui-remote"';
  await button('上传到 WebDAV').click();
  await answerConfirm('上传');
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /其他设备修改/);
  await answerConfirm('强制上传');
  await page.getByText('已上传配置到 WebDAV。', { exact: true }).waitFor();
  assert.deepEqual(JSON.parse(davState.text), draft);
  assert.equal(await editor.inputValue(), unsavedJson);
  davState.text = switched;
  davState.etag = '"ui-off"';
  await button('从 WebDAV 拉取').click();
  await confirmBox().getByRole('button', { name: '拉取', exact: true }).click();
  await confirmBox().getByRole('button', { name: '拉取并确认清理' }).waitFor();
  assert.match(await confirmBox().innerText(), /立即清除该配置下所有项目/);
  await answerConfirm('拉取并确认清理', false);
  assert.equal(await editor.inputValue(), unsavedJson);
  assert.deepEqual(await readConfig(), draft);
  davState.text = JSON.stringify(remoteConfig);
  davState.etag = '"ui-remote-2"';
  await button('从 WebDAV 拉取').click();
  await answerConfirm('拉取');
  await page.getByText('已从 WebDAV 拉取配置。', { exact: true }).waitFor();
  await waitEditorJson(remoteConfig);
  assert.deepEqual(await readConfig(), remoteConfig);
  assert.deepEqual(JSON.parse(await readFile(`${config}.bak`, 'utf8')), draft);
  await page.getByText('已与远端同步。', { exact: false }).waitFor();
  const output = join(root, 'art_source', 'images');
  await mkdir(output, { recursive: true });
  const name = referenceName;
  await sharp({ create: { width: 128, height: 80, channels: 3, background: '#308b78' } })
    .png()
    .toFile(join(output, name));
  await button('项目素材').click();
  await page.getByText(name, { exact: true }).click();
  const preview = page.getByRole('img', { name });
  await preview.waitFor();
  await page.getByText('来源未知', { exact: true }).waitFor();
  await preview.evaluate((img) => img.decode());
  assert.equal(await preview.evaluate((img) => img.naturalWidth), 128);
  await button('关闭预览').click();
  await preview.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 375, height: 812 });
  for (const [label, key] of [
    ['能力总览', 'overview'],
    ['接口配置', 'config'],
    ['任务与用量', 'history'],
    ['项目素材', 'files'],
    ['系统设置', 'system'],
  ]) {
    await button(label).click();
    await page.getByRole('heading', { level: 1 }).waitFor();
    await capture(`${key}-mobile`);
  }
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('接口配置').click();
  await button('表单配置').click();
  await button('添加接口').click();
  await field('接口名称').fill('form_bridge');
  await field('API 基础地址').fill(`http://127.0.0.1:${provider.address().port}/v1/images/generations`);
  await field('认证方式').selectOption('header');
  await field('请求头名称').fill('X-UI-Test');
  const originalConfig = await readConfig();
  const models = page.getByRole('dialog', { name: '选择模型' });
  const search = field('搜索模型');
  assert.deepEqual(calls, []);
  await button('获取模型').click();
  await page.getByRole('alert').filter({ hasText: 'API Key' }).waitFor();
  assert.deepEqual(calls, []);
  await field('API Key').fill(dummy);
  await button('获取模型').click();
  await models.waitFor();
  await models.getByText('共 7 个模型', { exact: false }).waitFor();
  assert.deepEqual(calls, ['GET /v1/models']);
  await capture('model-picker');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('model-picker-mobile');
  assert.ok(await models.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await page.setViewportSize({ width: 1290, height: 900 });
  await search.fill('not-listed');
  await models.getByText('没有匹配的模型', { exact: false }).waitFor();
  await search.fill('BRIDGE');
  await search.press('Enter');
  await models.waitFor({ state: 'hidden' });
  assert.equal(await field('默认模型 ID').inputValue(), 'bridge-test');
  await button('选择文生图模型').click();
  assert.equal(await field('填入位置').inputValue(), 'image');
  await button('image-photo-v3').click();
  assert.equal(await field('文生图模型').inputValue(), 'image-photo-v3');
  await button('选择默认模型 ID').click();
  await field('填入位置').selectOption('image');
  await models.getByRole('button', { name: /改用默认模型/ }).click();
  assert.equal(await field('文生图模型').inputValue(), '');
  await page.getByText('同步返回 · 请求与结果设置', { exact: true }).click();
  await button('选择其他模型 ID').click();
  await button('alternative-a').click();
  await button('alternative-b').click();
  await button('speech-pro').click();
  await button('speech-pro').click();
  await capture('model-multiple');
  await button('完成').click();
  assert.equal(await field('其他模型 ID').inputValue(), 'alternative-a, alternative-b');
  assert.deepEqual(calls, ['GET /v1/models']);
  assert.deepEqual(await readConfig(), originalConfig);
  await capture('models-ready');
  catalogMode = 'error';
  await button('刷新模型').click();
  await page.getByRole('alert').filter({ hasText: 'HTTP 524' }).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('private-error'));
  catalogMode = 'empty';
  await button('刷新模型').click();
  await page.getByRole('alert').filter({ hasText: '没有返回可用模型' }).waitFor();
  catalogMode = 'delay';
  await button('获取模型').click();
  await button('获取中…').waitFor();
  assert.ok(await button('获取中…').isDisabled());
  const delayed = await waitForMock(pendingModels, 'model lookup');
  await field('API Key').fill('changed-key');
  await button('获取模型').waitFor();
  delayed.end('{"data":[{"id":"old-list"}]}');
  catalogMode = 'normal';
  assert.equal(await field('默认模型 ID').inputValue(), 'bridge-test');
  assert.deepEqual(calls.splice(0), Array(4).fill('GET /v1/models'));
  await field('凭据来源').selectOption('env');
  await field('环境变量名').fill('MEDIA_UI_MOCK_ONLY');
  await button('获取模型').click();
  await page.getByRole('alert').filter({ hasText: '先保存接口' }).waitFor();
  assert.equal(await models.isVisible(), false);
  assert.deepEqual(await readConfig(), originalConfig);
  await field('结果 Base64 字段').fill('output.png');
  await field('异步轮询').check();
  await field('轮询路径').fill('jobs/{id}');
  await field('任务 ID 字段').fill('task.ref');
  await field('状态字段').fill('state');
  await field('成功状态').fill('done');
  await capture('polling');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('polling-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('保存接口').click();
  await page.getByRole('status').filter({ hasText: '已保存 form_bridge' }).waitFor();
  assert.deepEqual(calls, []);
  assert.deepEqual((await readConfig()).profiles.form_bridge.images.generate.models, [
    'alternative-a',
    'alternative-b',
  ]);
  await button('获取模型').click();
  await models.waitFor();
  await search.press('Escape');
  await models.waitFor({ state: 'hidden' });
  assert.deepEqual(calls.splice(0), ['GET /v1/models']);
  assert.ok(await button('保存接口').isDisabled());
  await ability('图生图').click();
  assert.equal(await field('图生图请求路径').inputValue(), 'images/edits');
  assert.equal(await field('参考图格式').inputValue(), 'multipart');
  await button('选择图生图模型').click();
  assert.equal(await field('填入位置').inputValue(), 'image_to_image');
  await button('image-photo-v3').click();
  await field('图生图请求路径').fill('variations');
  await field('参考图格式').selectOption('data_uri_array');
  await field('最多参考图数').selectOption('2');
  await field('参考图格式').selectOption('base64');
  assert.equal(await field('最多参考图数').count(), 0);
  await field('参考图格式').selectOption('data_uri_array');
  await field('参考图字段名').fill('prompt');
  await button('保存接口').click();
  await page.getByRole('alert').filter({ hasText: '参考图字段名' }).waitFor();
  await field('参考图字段名').fill('sources');
  await field('最多参考图数').selectOption('3');
  await field('启用重绘强度（strength）').check();
  await field('默认重绘强度').fill('0.45');
  await capture('reference-config');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('reference-config-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('保存接口').click();
  await page.getByRole('status').filter({ hasText: '已保存 form_bridge' }).waitFor();
  assert.deepEqual((await readConfig()).profiles.form_bridge.images.from_image, {
    path: 'variations',
    model: 'image-photo-v3',
    transport: 'json',
    image_encoding: 'data_uri_array',
    image_field: 'sources',
    max_input_images: 3,
    params: { strength: { type: 'number', min: 0, max: 1, default: 0.45 } },
  });
  await button('系统设置').click();
  await button('默认路由').click();
  await field('文生图').selectOption('form_bridge');
  await field('图生图').selectOption('form_bridge');
  await capture('routing');
  await button('保存路由').click();
  await page.getByRole('status').filter({ hasText: '默认路由已保存' }).waitFor();
  assert.equal((await readConfig()).defaults.image, 'form_bridge');
  assert.equal((await readConfig()).defaults.image_to_image, 'form_bridge');
  assert.deepEqual(calls, []);
  const client = new Client(
    { name: 'console-form-test', version: '1.0.0' },
    { capabilities: { roots: {} } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'serve'],
    cwd: base,
    env: {
      MEDIA_API_CONFIG: config,
      MEDIA_UI_MOCK_ONLY: dummy,
      MEDIA_API_TASK_KEY: randomBytes(32).toString('base64'),
    },
  });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(root).href }] }));
  try {
    await client.connect(transport);
    const invoke = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, `Failed ${name}`);
      return result.structuredContent;
    };
    const list = await invoke('media_list_models', { profile: 'form_bridge', capability: 'image' });
    assert.deepEqual(
      list.models.map((m) => m.model),
      ['bridge-test', 'alternative-a', 'alternative-b'],
    );
    assert.equal(
      list.models.every((m) => m.configured && m.async),
      true,
    );
    assert.deepEqual(calls, []);
    const pending = await invoke('media_generate_image', { prompt: 'form integration', wait: false });
    const result = await invoke('media_get_task', { task_id: pending.task_id, preview: false });
    assert.equal(result.files.length, 1);
    await invoke('media_set_asset_tags', { asset_id: result.media[0].asset_id, tags: ['选片'] });
    assert.deepEqual(await readFile(result.files[0]), await readFile(join(output, name)));
    assert.deepEqual(calls, ['POST /v1/images/generations', 'GET /v1/jobs/bridge']);
    const refs = await invoke('media_list_models', {
      profile: 'form_bridge',
      capability: 'image_to_image',
    });
    assert.deepEqual(
      refs.models.map((m) => [m.model, m.max_input_images]),
      [['image-photo-v3', 3]],
    );
    const excessive = await client.callTool({
      name: 'media_generate_image',
      arguments: { prompt: 'do not submit', images: Array(4).fill(`art_source/images/${name}`) },
    });
    assert.equal(excessive.isError, true);
    assert.equal(excessive.structuredContent.submitted, false);
    const variation = await invoke('media_generate_image', {
      prompt: 'MCP variation',
      image: `art_source/images/${name}`,
    });
    assert.equal(variation.files.length, 1);
    assert.notEqual(variation.files[0], join(output, name));
    assert.deepEqual(await readFile(variation.files[0]), await readFile(join(output, name)));
    assert.deepEqual(calls.splice(0), [
      'POST /v1/images/generations',
      'GET /v1/jobs/bridge',
      'POST /v1/variations',
    ]);
  } finally {
    await client.close();
  }
  await openStudio();
  assert.equal(await field('接口与模型').inputValue(), JSON.stringify(['form_bridge', 'image-photo-v3']));
  assert.ok(await button('检查并测试').isDisabled());
  await capture('studio');
  await field('提示词').fill('保留第一张的构图，参考第二张的色调');
  await button('从项目素材选择').click();
  const loadedAssets = () => page.locator('.library-list[aria-busy="false"]').waitFor();
  // 在同一次变更中检查列表状态，避免旧结果短暂标成已加载。
  const filterBusy = await field('素材标签').evaluate(async (select) => {
    select.value = '选片';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    return select.closest('.library-list').getAttribute('aria-busy');
  });
  assert.equal(filterBusy, 'true');
  await loadedAssets();
  assert.equal(await page.locator('.asset-row').count(), 1);
  await field('素材标签').selectOption('');
  await loadedAssets();
  await page.getByText(name, { exact: true }).click();
  await button('用于接口测试').click();
  const first = page.getByRole('img', { name: `参考图 1 · ${name}` });
  await first.waitFor();
  const picker = field('选择本机参考图');
  const bad = { name: 'bad.gif', mimeType: 'image/gif', buffer: Buffer.from('bad') };
  await picker.setInputFiles(bad);
  await page.getByRole('alert').filter({ hasText: 'PNG' }).waitFor();
  await picker.setInputFiles({ ...bad, name: 'corrupt.png', mimeType: 'image/png' });
  await page.getByRole('alert').filter({ hasText: '无法预览' }).waitFor();
  assert.ok(await button('检查并测试').isDisabled());
  await button('移除参考图 2').click();
  const other = await sharp({ create: { width: 160, height: 95, channels: 3, background: '#ecb872' } })
    .webp()
    .toBuffer();
  const localFile = { name: 'private-colors.webp', mimeType: 'image/webp', buffer: other };
  await picker.setInputFiles([localFile, localFile, localFile]);
  await page.getByRole('alert').filter({ hasText: '还可添加 2 张参考图' }).waitFor();
  await picker.setInputFiles([localFile, localFile]);
  await button('移除参考图 3').click();
  await page.getByRole('img', { name: '参考图 2 · private-colors.webp' }).waitFor();
  await button('前移参考图 2').click();
  await page.getByRole('img', { name: '参考图 1 · private-colors.webp' }).waitFor();
  await button('后移参考图 1').click();
  await first.waitFor();
  await field('输出尺寸').fill('9000x9000');
  await button('检查并测试').click();
  await page.getByRole('alert').filter({ hasText: '4096' }).waitFor();
  assert.deepEqual(calls, []);
  await field('输出尺寸').fill('896x640');
  assert.equal(await field('重绘强度 · strength').inputValue(), '0.45');
  await field('重绘强度 · strength').fill('0.75');
  await capture('studio-ready');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('studio-mobile');
  await button('检查并测试').click();
  const confirm = page.getByRole('dialog', { name: '确认接口测试' });
  await confirm.waitFor();
  assert.ok((await confirm.innerText()).includes('/v1/variations'));
  assert.ok((await confirm.innerText()).includes('JSON · 同步返回'));
  assert.ok((await confirm.innerText()).includes('data.*.url'));
  assert.ok((await confirm.innerText()).includes('data.*.b64_json'));
  assert.ok((await confirm.innerText()).includes('sources'));
  assert.ok((await confirm.innerText()).includes('896x640'));
  assert.ok((await confirm.innerText()).includes('0.75'));
  assert.ok((await confirm.innerText()).includes('保留第一张的构图'));
  assert.ok(await confirm.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await confirm.getByText('价格未知，服务商仍可能收费。').waitFor();
  await capture('studio-confirm');
  await confirm.getByRole('button', { name: '取消' }).click();
  await confirm.waitFor({ state: 'hidden' });
  assert.deepEqual(calls, []);
  await page.setViewportSize({ width: 1366, height: 900 });
  await button('检查并测试').click();
  await button('确认发送测试').click();
  const generated = page.getByRole('img', { name: '生成结果 1' });
  await generated.waitFor();
  await generated.evaluate((img) => img.decode());
  assert.equal(await generated.evaluate((img) => img.naturalWidth), 128);
  await capture('studio-done');
  await button('用结果 1 继续图生图').click();
  const reused = page.getByRole('img', { name: /参考图 1 · \d{14}-/ });
  await reused.waitFor();
  assert.notEqual(await reused.getAttribute('alt'), `参考图 1 · ${name}`);
  assert.equal(await page.getByRole('button', { name: /移除参考图/ }).count(), 1);
  assert.equal(await field('提示词').inputValue(), '保留第一张的构图，参考第二张的色调');
  const pngUri = `data:image/png;base64,${(await readFile(join(output, name))).toString('base64')}`;
  assert.deepEqual(variations, [
    {
      model: 'image-photo-v3',
      prompt: 'MCP variation',
      size: '1024x1024',
      n: 1,
      sources: [pngUri],
      strength: 0.45,
    },
    {
      model: 'image-photo-v3',
      prompt: '保留第一张的构图，参考第二张的色调',
      size: '896x640',
      strength: 0.75,
      n: 1,
      sources: [pngUri, `data:image/webp;base64,${other.toString('base64')}`],
    },
  ]);
  assert.deepEqual(calls, ['POST /v1/variations']);
  await field('提示词').fill('mock timeout');
  await field('重绘强度 · strength').fill('0');
  await button('检查并测试').click();
  await button('确认发送测试').click();
  const timeout = page.getByRole('alert').filter({ hasText: 'HTTP 524' });
  await timeout.waitFor();
  await page.getByText('结果待核对', { exact: true }).waitFor();
  assert.match(await timeout.innerText(), /避免重复扣费/);
  assert.ok(!(await page.locator('body').innerText()).includes('private-error'));
  assert.deepEqual(variations.at(-1).sources, [pngUri]);
  assert.equal(variations.at(-1).strength, 0);
  assert.deepEqual(calls, ['POST /v1/variations', 'POST /v1/variations']);
  await field('测试能力').selectOption('image');
  assert.equal(await field('选择本机参考图').count(), 0);
  assert.equal(await field('提示词').inputValue(), '');
  await field('提示词').fill('form integration');
  await capture('test-text');
  await button('检查并测试').click();
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /可能重复收费/);
  assert.ok(!(await confirm.innerText()).includes('原图'));
  await button('确认发送测试').click();
  await generated.waitFor({ timeout: 20000 });
  assert.deepEqual(calls.slice(2), ['POST /v1/images/generations', 'GET /v1/jobs/bridge']);
  await button('任务与用量').click();
  await page.locator('tbody tr').filter({ hasText: '图生图' }).nth(2).waitFor();
  assert.equal(await page.locator('tbody tr').filter({ hasText: '失败' }).count(), 1);
  // Keep a real provider connection open while the console tab is reloaded.
  await openStudio();
  await field('选择本机参考图').setInputFiles(join(output, name));
  await field('提示词').fill('slow upload');
  await button('检查并测试').click();
  await button('确认发送测试').click();
  const running = page.getByRole('region', { name: '最近一次测试' });
  await running.getByText('等待服务商', { exact: true }).waitFor();
  await waitForMock(slowUpload, 'slow upload');
  const confirmedCount = calls.length;
  const requestId = await running.locator('code').first().innerText();
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.ok(!JSON.stringify(variations).includes(requestId));
  // A restored tab may see a connection failure and then a missing local row.
  // Exercise the studio without the activity page's independent workspace refresh.
  await page.goto('about:blank');
  let statusReads = 0;
  const retryStatus = async (route) => {
    assert.equal(route.request().postDataJSON().request_id, requestId);
    statusReads++;
    if (statusReads === 1) return route.abort('failed');
    if (statusReads === 2)
      return route.fulfill({ json: { phase: 'unknown', next_action: 'check_provider_history' } });
    return route.continue();
  };
  await page.route('**/api/submission', retryStatus);
  await page.route('**/api/state*', (route) => route.abort('failed'), { times: 1 });
  await page.goto(`${mock.url}/test`);
  await running.getByText('等待服务商', { exact: true }).waitFor({ timeout: 12000 });
  await page.unroute('**/api/submission', retryStatus);
  assert.ok(statusReads >= 3);
  assert.equal(calls.length, confirmedCount);
  await page.reload();
  await button('任务与用量').click();
  await running.getByText('等待服务商', { exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('slow-after-refresh');
  await page.reload();
  await button('任务与用量').click();
  await running.getByText('等待服务商', { exact: true }).waitFor();
  assert.equal(await running.locator('code').first().innerText(), requestId);
  assert.ok(!page.url().includes(requestId));
  // A failed activity refresh must not leave receipts and history stale after the panel recovers.
  await page.route('**/api/activity*', (route) => route.abort('failed'), { times: 1 });
  finishUpload.resolve();
  await running.getByText('已保存', { exact: true }).waitFor();
  assert.match(await running.innerText(), /\.png/);
  assert.equal(calls.length, confirmedCount);
  assert.equal(variations.filter((v) => v.prompt === 'slow upload').length, 1);
  await capture('saved-after-refresh');
  const savedName = (await running.innerText()).match(/\d{14}-[a-f0-9-]+\.png/)?.[0];
  assert.ok(savedName);
  // 慢请求返回前，上一笔文生图记录仍排在第一行。等本次图生图写入后再展开。
  const latestResults = page
    .locator('table tbody tr')
    .first()
    .filter({ hasText: '图生图' })
    .locator('summary');
  await latestResults.waitFor({ timeout: 12000 });
  assert.equal(await page.locator('table .asset-source').count(), 0);
  await latestResults.click();
  await page.locator('table .asset-source').filter({ hasText: savedName }).first().waitFor({
    state: 'attached',
    timeout: 10000,
  });
  // 追加超过一页的素材，验证分批加载（首屏 120 项，加载更多后显示全部）。
  const filler = await readFile(join(output, name));
  const fillerTime = new Date('2026-12-01T00:00:00Z');
  await Promise.all(
    Array.from({ length: 121 }, async (_, i) => {
      const file = join(output, `20261227${String(i).padStart(6, '0')}-aabbccdd-aaa-1.png`);
      await writeFile(file, filler);
      await utimes(file, fillerTime, fillerTime);
    }),
  );
  await button('项目素材').click();
  await page.getByText(savedName, { exact: true }).waitFor();
  assert.equal(await page.locator('.asset-row').count(), 120);
  const selectAll = page.getByLabel('全选', { exact: true });
  const filters = page.locator('.library-filters');
  const searchAssets = filters.getByPlaceholder('按文件名筛选');
  // 旧的第二页晚于新筛选到达，不能恢复旧的总数或带入隐藏的选择。
  const delayedPage = Promise.withResolvers();
  const releasePage = Promise.withResolvers();
  const pageDone = Promise.withResolvers();
  await page.route(
    '**/api/files?*offset=120*',
    async (route) => {
      delayedPage.resolve();
      await releasePage.promise;
      try {
        await route.fulfill({
          json: { items: [], total: 130, all_total: 130, next_offset: 130, tags: [] },
        });
      } finally {
        pageDone.resolve();
      }
    },
    { times: 1 },
  );
  try {
    await selectAll.check();
    await button('加载更多').click();
    await waitForMock(delayedPage, 'second gallery page');
    await searchAssets.fill(savedName);
    await page.getByText('已选择 0 项', { exact: true }).waitFor();
    await loadedAssets();
  } finally {
    releasePage.resolve();
  }
  await waitForMock(pageDone, 'delayed gallery response');
  assert.equal(await page.locator('.asset-row').count(), 1);
  assert.equal(await page.locator('.library-more').count(), 0);
  // 新查询失败时不能展示上次的素材。重试保留筛选条件并重新读取第一页。
  await page.route(
    '**/api/files?*query=aabbccdd*',
    (route) => route.fulfill({ status: 503, json: { error: '模拟素材查询失败' } }),
    { times: 1 },
  );
  await selectAll.check();
  await searchAssets.fill('aabbccdd');
  const failedSearch = page.getByRole('alert').filter({ hasText: '模拟素材查询失败' });
  await failedSearch.waitFor();
  assert.equal(await page.locator('.asset-row').count(), 0);
  assert.equal(await page.locator('.library-more').count(), 0);
  assert.equal(await button('清除所选标签').isDisabled(), true);
  await failedSearch.getByRole('button', { name: '刷新' }).click();
  await failedSearch.waitFor({ state: 'hidden' });
  await loadedAssets();
  assert.equal(await page.locator('.asset-row').filter({ hasText: 'aabbccdd' }).count(), 120);
  await searchAssets.fill('');
  await loadedAssets();
  await selectAll.check();
  assert.equal(await page.locator('.asset-select:checked').count(), 120);
  await page.route(
    '**/api/files?*offset=120*',
    (route) => route.fulfill({ status: 503, json: { error: '模拟加载更多失败' } }),
    { times: 1 },
  );
  await button('加载更多').click();
  const failedPage = page.getByRole('alert').filter({ hasText: '模拟加载更多失败' });
  await failedPage.waitFor();
  assert.equal(await page.locator('.asset-select:checked').count(), 120);
  await failedPage.getByRole('button', { name: '刷新' }).click();
  await page.waitForFunction(() => !document.querySelector('.library-more'));
  assert.equal(await page.locator('.asset-select:checked').count(), 120);
  assert.ok((await page.locator('.asset-row').count()) > 120);
  assert.equal(await page.locator('.asset-select').last().isDisabled(), true);
  await page.getByText('每次最多选择 120 项。', { exact: true }).waitFor();
  await button('取消选择').click();
  assert.equal(await page.locator('.asset-select').last().isEnabled(), true);
  await page.getByText(savedName, { exact: true }).click();
  const sourcePanel = page.getByRole('region', { name: '生成来源' });
  await sourcePanel.getByText('外部上传').waitFor();
  assert.match(await sourcePanel.innerText(), /image-photo-v3/);
  assert.ok(!(await sourcePanel.innerText()).includes('slow upload'));
  await capture('asset-origin-mobile');
  // 在素材预览弹窗中编辑本地标签，保存后列表同步显示。
  await page.locator('.tag-editor input').fill('界面标签, 选片');
  await button('保存标签').click();
  await page.getByText('标签已保存。', { exact: true }).waitFor();
  await button('关闭预览').click();
  await page.getByText('界面标签 · 选片', { exact: true }).waitFor();
  // 素材库筛选与排序：按标签、类型、文件名过滤，支持排序与空结果提示。
  await filters.getByLabel('素材标签', { exact: true }).selectOption('选片');
  await loadedAssets();
  assert.equal(await page.locator('.asset-row').count(), 2);
  await page.locator('.asset-row').filter({ hasText: savedName }).waitFor();
  await filters.getByLabel('素材标签', { exact: true }).selectOption('');
  await loadedAssets();
  assert.ok((await page.locator('.asset-row').count()) > 1);
  await filters.getByLabel('素材类型', { exact: true }).selectOption('audio');
  await page.getByText('没有符合筛选条件的素材。', { exact: true }).waitFor();
  await filters.getByLabel('素材类型', { exact: true }).selectOption('');
  await filters.getByPlaceholder('按文件名筛选').fill('no-such-asset');
  await page.getByText('没有符合筛选条件的素材。', { exact: true }).waitFor();
  await filters.getByPlaceholder('按文件名筛选').fill('');
  await filters.getByLabel('排序方式', { exact: true }).selectOption('name');
  await loadedAssets();
  const assetNames = await page.locator('.asset-row strong').allInnerTexts();
  assert.deepEqual(assetNames, [...assetNames].sort());
  await filters.getByLabel('排序方式', { exact: true }).selectOption('newest');
  // 批量标签：勾选多个素材后统一应用、清除与取消选择。
  await page.getByLabel(`选择 ${savedName}`, { exact: true }).check();
  await page.getByLabel(`选择 ${name}`, { exact: true }).check();
  await page.getByText('已选择 2 项', { exact: true }).waitFor();
  await page.locator('.batch-tags .field input').fill('批量, 精选');
  await button('应用标签').click();
  await page.getByText('已更新 2 项素材标签。', { exact: true }).waitFor();
  await page
    .locator('.asset-row')
    .filter({ hasText: savedName })
    .filter({ hasText: '批量 · 精选' })
    .waitFor();
  await page.getByLabel(`选择 ${savedName}`, { exact: true }).check();
  await page.getByLabel(`选择 ${name}`, { exact: true }).check();
  await button('清除所选标签').click();
  await page.getByText('已清除 2 项素材标签。', { exact: true }).waitFor();
  assert.equal(
    await page.locator('.asset-row').filter({ hasText: savedName }).filter({ hasText: '批量' }).count(),
    0,
  );
  await page.getByLabel(`选择 ${savedName}`, { exact: true }).check();
  await button('取消选择').click();
  await page.getByText('已选择 0 项', { exact: true }).waitFor();
  await page.setViewportSize({ width: 1290, height: 900 });
  await checkPlayback(page, root, await readConfig());
  await button('能力总览').click();
  await page
    .locator('tbody tr')
    .filter({ hasText: '图生图' })
    .filter({ hasText: 'image-photo-v3' })
    .waitFor();
  const overrides = await readConfig();
  overrides.budget = { daily_usd: 2, monthly_usd: 20 };
  const bridge = overrides.profiles.form_bridge;
  bridge.images.generate.poll.cancel = { method: 'POST', path: 'jobs/{id}/cancel' };
  bridge.images.generate.model_settings = [
    {
      model: 'alternative-a',
      cost_usd: 0,
      size: '768x512',
      sizes: ['512x512', '768x512'],
      tags: ['插画预设'],
    },
    { model: 'alternative-b', enabled: false },
  ];
  bridge.audio = {
    speech: {
      path: 'audio/speech',
      model: 'speaker',
      model_settings: [{ model: 'speaker', voices: ['alto', 'tenor'], voice: 'tenor' }],
    },
  };
  await writeFile(config, JSON.stringify(overrides));
  const store = new TaskStore(config);
  let workflowCode;
  let cancellableCode;
  try {
    for (let i = 0; i < 11; i++)
      store.record(root, { profile: `history-${i}`, action: 'image', count: 1, status: 'completed' }, 30);
    for (let i = 0; i < 11; i++) {
      const job = await store.begin(
        root,
        {
          value: 'local-only',
          output: join(root, overrides.output),
          action: 'image',
          profile: 'form_bridge',
          model: 'bridge-test',
          kind: i === 1 ? 'download' : 'poll',
          ...receiptRoutes(bridge, bridge.images.generate.poll),
          ...([1, 2, 10].includes(i) ? {} : { cancelEndpoint: undefined }),
          n: 1,
          covered: [],
          mapping: { url: '', base64: '' },
        },
        3600,
        i === 0 ? 'workflow-step' : undefined,
      );
      if (i === 0) {
        workflowCode = job.code;
        store.progress(job.code, 10, 42);
      } else if (i === 10) {
        cancellableCode = job.code;
      } else if (i === 2) {
        store.progress(job.code, 10, 65);
        job.entry.contentReady = true;
        await store.update(job);
      }
      store.release(job);
    }
  } finally {
    store.close();
  }
  const before = calls.length;
  await button('刷新工作区').click();
  await page.getByText('插画预设', { exact: true }).waitFor();
  await openStudio();
  await field('测试能力').selectOption('image');
  const pickModel = async (id) => field('接口与模型').selectOption(JSON.stringify(['form_bridge', id]));
  await pickModel('alternative-a');
  assert.equal(await field('输出尺寸').inputValue(), '768x512');
  await field('输出尺寸').selectOption('512x512');
  await pickModel('alternative-b');
  await field('提示词').fill('local check');
  await page.getByText('该模型已停用，请明确选择其他模型。').waitFor();
  assert.ok(await button('检查并测试').isDisabled());
  await pickModel('alternative-a');
  assert.equal(await field('输出尺寸').inputValue(), '768x512');
  await button('检查并测试').click();
  await confirm.getByText('每次提交估价 $0.00').waitFor();
  assert.match(await confirm.innerText(), /今日剩余 \$2.00/);
  assert.ok(await button('确认发送测试').isEnabled());
  await confirm.getByRole('button', { name: '取消' }).click();
  await pickModel('bridge-test');
  await button('检查并测试').click();
  await confirm.getByText('已启用金额上限，请先配置价格。').waitFor();
  assert.ok(await button('确认发送测试').isDisabled());
  await confirm.getByRole('button', { name: '取消' }).click();
  await field('测试能力').selectOption('speech');
  await pickModel('speaker');
  assert.equal(await field('音色').inputValue(), 'tenor');
  await field('音色').selectOption('alto');
  await capture('model-settings');
  await button('能力总览').click();
  let jobPhase = 'recoverable';
  let localChecks = 0;
  const workerStatus = async (route) => {
    localChecks++;
    assert.equal(route.request().postDataJSON().request_id, requestId);
    const pending = jobPhase === 'recoverable';
    await route.fulfill({
      json: {
        phase: jobPhase,
        next_action: pending ? 'check_receipts' : 'none',
        receipts: pending
          ? [
              {
                task_id: cancellableCode,
                status: 'pending',
                resume_with: 'media_get_task',
                expires: Date.now() + 3600000,
              },
            ]
          : [],
      },
    });
  };
  await page.route('**/api/submission', workerStatus);
  await button('任务与用量').click();
  await running.getByText('可恢复', { exact: true }).waitFor();
  await page.getByRole('heading', { name: '共享预算' }).waitFor();
  const receipts = page.getByRole('list', { name: '待恢复任务' });
  const taskRows = receipts.getByRole('listitem');
  const taskPage = page.locator('section').filter({ has: field('筛选任务') });
  const historyPage = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: '最近的提交' }) });
  const taskLoaded = () => page.locator('.task-list[aria-busy="false"]').waitFor();
  await receipts.waitFor();
  assert.equal(await taskRows.count(), 10);
  await taskPage.getByRole('button', { name: '下一页' }).click();
  await taskLoaded();
  assert.equal(await taskRows.count(), 1);
  assert.ok((await receipts.innerText()).includes(workflowCode));
  assert.match(await receipts.innerText(), /media_run_workflow/);
  await historyPage.getByText('history-10', { exact: true }).waitFor();
  await historyPage.getByRole('button', { name: '下一页' }).click();
  await historyPage.getByText('history-0', { exact: true }).waitFor();
  assert.equal(await taskRows.count(), 1);
  await historyPage.getByRole('button', { name: '上一页' }).click();
  await historyPage.getByText('history-10', { exact: true }).waitFor();
  await taskPage.getByRole('button', { name: '上一页' }).click();
  await taskLoaded();
  const holder = new TaskStore(config);
  try {
    await holder.claim(root, cancellableCode);
    await field('筛选任务').selectOption('in_use');
    await taskLoaded();
    assert.equal(await taskRows.count(), 1);
    assert.equal(await receipts.getByRole('button', { name: '取消任务' }).count(), 0);
  } finally {
    holder.close();
  }
  await field('筛选任务').selectOption('download');
  await taskLoaded();
  assert.equal(await taskRows.count(), 1);
  assert.match(await receipts.innerText(), /media_get_task/);
  assert.equal(await receipts.getByRole('button', { name: '取消任务' }).count(), 0);
  jobPhase = 'completed';
  await running.getByText('已保存', { exact: true }).waitFor({ timeout: 12000 });
  assert.ok(localChecks >= 2);
  assert.ok(!(await running.innerText()).includes(cancellableCode));
  assert.equal(await field('筛选任务').inputValue(), 'download');
  await field('筛选任务').selectOption('in_use');
  await page.getByText('没有符合筛选条件的任务。').waitFor();
  await field('筛选任务').selectOption('workflow');
  await taskLoaded();
  assert.equal(await taskRows.count(), 1);
  assert.match(await receipts.innerText(), /recover_only/);
  assert.match(await receipts.innerText(), /到期/);
  assert.equal(await receipts.getByRole('progressbar').getAttribute('value'), '42');
  await capture('workflow');
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('workflow-mobile');
  await field('筛选任务').selectOption('pending');
  await taskLoaded();
  assert.equal(await taskRows.count(), 10);
  assert.match(await receipts.innerText(), /已生成，待取件/);
  assert.doesNotMatch(await receipts.innerText(), /65%/);
  assert.equal(await receipts.getByRole('button', { name: '取消任务' }).count(), 1);
  assert.equal(await taskRows.filter({ hasText: '待取件' }).getByRole('button').count(), 0);
  await field('筛选任务').selectOption('all');
  await taskLoaded();
  jobPhase = 'recoverable';
  await running.getByRole('button', { name: '查询本地状态' }).click();
  await running.getByText('可恢复', { exact: true }).waitFor();
  // 取消任务按钮：二次确认、返回以及请求体校验（接口由路由桩返回，不触发真实请求）。
  let cancelledTask;
  await page.route('**/api/cancel', async (route) => {
    cancelledTask = route.request().postDataJSON();
    jobPhase = 'cancelled';
    await route.fulfill({ json: { status: 'cancelled' } });
  });
  const firstTask = taskRows.first();
  await firstTask.getByRole('button', { name: '取消任务' }).click();
  await firstTask.getByRole('button', { name: '确认取消' }).waitFor();
  await firstTask.getByRole('button', { name: '返回' }).click();
  await firstTask.getByRole('button', { name: '取消任务' }).waitFor();
  await firstTask.getByRole('button', { name: '取消任务' }).click();
  await firstTask.getByRole('button', { name: '确认取消' }).click();
  await page.getByText('已发送取消请求，请核对任务状态和服务商账单。').waitFor();
  assert.equal(cancelledTask.task_id, cancellableCode);
  await running.getByText('已取消', { exact: true }).waitFor({ timeout: 2500 });
  assert.ok(!(await running.innerText()).includes(cancellableCode));
  await page.unroute('**/api/submission', workerStatus);
  await page.unroute('**/api/cancel');
  await page.setViewportSize({ width: 1290, height: 900 });
  await capture('budget');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('budget-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });

  await system('通用设置');
  assert.equal(await field('每日上限（美元）').inputValue(), '2');
  assert.equal(await field('提交历史保留天数').inputValue(), '31');
  await field('提交历史保留天数').fill('0');
  await button('保存设置').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /立即清除该配置下所有项目/);
  await answerConfirm('保存并确认清理', false);
  assert.deepEqual(await readConfig(), overrides);
  await field('提交历史保留天数').fill('7');
  await field('单次上限（美元）').fill('0.075');
  await field('单次最多生成图片').fill('2');
  await capture('settings');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('settings-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('保存设置').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /从 31 天改为 7 天/);
  await answerConfirm('保存并确认清理');
  await page.getByText('系统设置已保存。', { exact: true }).waitFor();
  overrides.history_days = 7;
  overrides.budget.per_request_usd = 0.075;
  overrides.budget.max_count = 2;
  await button('接口配置').click();
  await button('编辑 form_bridge').click();
  await button('复制接口').click();
  assert.equal(await field('接口名称').inputValue(), 'form_bridge_2');
  assert.equal(await field('API Key').inputValue(), '');
  assert.deepEqual(await readConfig(), overrides);
  await system('高级 JSON');
  await button('接口配置').click();
  assert.equal(await field('接口名称').inputValue(), 'form_bridge_2');
  await button('编辑 form_bridge').click();
  await answerConfirm('放弃修改');
  await system('高级 JSON');
  const missing = {
    version: 2,
    default: 'mengma',
    profiles: {
      mengma: {
        base_url: 'https://mengmaai.pro/v1',
        auth: { type: 'none' },
        images: { generate: { path: 'custom' } },
      },
    },
  };
  await field('完整配置 JSON').fill(JSON.stringify(missing));
  await field('服务商预设').selectOption('mengma');
  await button('预览预设更新').click();
  await answerConfirm('填入草稿');
  const updatedDraft = JSON.parse(await field('完整配置 JSON').inputValue());
  assert.equal(updatedDraft.profiles.mengma.images.from_image.transport, 'multipart');
  assert.equal(updatedDraft.profiles.mengma.images.generate.path, 'custom');
  assert.deepEqual(updatedDraft.profiles.mengma.auth, { type: 'none' });
  assert.deepEqual(await readConfig(), overrides);
  // 上传期间切换到任务页。上传响应的默认第一页不能覆盖用户刚选中的筛选条件。
  const uploadStarted = Promise.withResolvers();
  const uploadDone = Promise.withResolvers();
  davState.beforePut = async () => {
    uploadStarted.resolve();
    await uploadDone.promise;
  };
  try {
    await button('WebDAV 同步').click();
    await button('上传到 WebDAV').click();
    await answerConfirm('上传');
    await waitForMock(uploadStarted, 'background WebDAV upload');
    await button('任务与用量').click();
    await field('筛选任务').selectOption('download');
    await taskLoaded();
  } finally {
    uploadDone.resolve();
    delete davState.beforePut;
  }
  await page.locator('.webdav-panel').getByText('已上传配置到 WebDAV。').waitFor({ state: 'attached' });
  await receipts.waitFor({ timeout: 2500 });
  assert.equal(await taskRows.count(), 1);
  assert.equal(await field('筛选任务').inputValue(), 'download');
  // 其他进程更改预算后，从轻量轮询发现修订号变化，刷新余额和上限，但保留 JSON 草稿。
  const externalBudget = { ...overrides, budget: { ...overrides.budget, daily_usd: 9.5 } };
  await writeFile(config, JSON.stringify(externalBudget));
  await page.locator('.summary-strip strong').filter({ hasText: '/ $9.50' }).waitFor({ timeout: 12000 });
  assert.equal(await field('筛选任务').inputValue(), 'download');
  await system('高级 JSON');
  await page.getByText('磁盘配置已变化，草稿已保留。', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(await field('完整配置 JSON').inputValue()), updatedDraft);
  assert.ok(await button('校验并保存').isDisabled());
  assert.equal(calls.length, before);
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
  assert.equal(await page.getByLabel('Check interval (minutes)').inputValue(), '2');
  assert.ok(!(await page.getByRole('checkbox', { name: 'Auto-pull' }).isChecked()));
  assert.ok(!(await page.getByRole('checkbox', { name: 'Auto-push' }).isChecked()));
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
  // 恢复双向同步，模拟另一台电脑更新远端，再次打开后应只拉取，草稿不能被轮询丢弃。
  await system('WebDAV 同步');
  await autoPull.check();
  await autoPush.check();
  await button('保存 WebDAV 设置').click();
  await page.getByText('WebDAV 连接已保存。', { exact: true }).waitFor();
  await page.getByText('已与远端同步。', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(davState.text), externalBudget);
  const latest = { ...externalBudget, max_concurrency: 12 };
  davState.text = JSON.stringify(latest);
  davState.etag = '"another-device"';
  const versionBefore = davState.version;
  await page.reload();
  await system('通用设置');
  await page.waitForFunction(
    () => document.querySelector('input[aria-label="进程并发数"]')?.value === '12',
  );
  assert.equal(davState.version, versionBefore);
  assert.deepEqual(await readConfig(), latest);
  await field('进程并发数').fill('13');
  await button('保存设置').click();
  await page.getByText('系统设置已保存。', { exact: true }).waitFor();
  await button('WebDAV 同步').click();
  await page.getByText('已自动推送本机配置。', { exact: true }).waitFor({ timeout: 12000 });
  assert.equal(JSON.parse(davState.text).max_concurrency, 13);
  assert.equal(davState.version, versionBefore + 1);
  await writeFile(config, JSON.stringify({ ...latest, max_concurrency: 14 }));
  davState.text = JSON.stringify({ ...latest, max_concurrency: 15 });
  davState.etag = '"conflicting-device"';
  await page.reload();
  await button('处理同步冲突').click();
  await page.getByText('两端都已修改。自动同步已暂停，请选择保留哪一份配置。', { exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('sync-conflict-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  assert.equal((await readConfig()).max_concurrency, 14);
  assert.equal(JSON.parse(davState.text).max_concurrency, 15);
  await autoPull.uncheck();
  await autoPush.uncheck();
  await button('保存 WebDAV 设置').click();
  await page.getByText('WebDAV 连接已保存。', { exact: true }).waitFor();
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
      /[/\\]scripts[/\\](test-ui|test-preview|ui-support)\.mjs:(\d+):(\d+)/,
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
