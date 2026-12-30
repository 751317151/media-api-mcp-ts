import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
import { TaskStore } from '../dist/tasks/store.js';

const candidates = [
  process.env.MEDIA_TEST_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  chromium.executablePath(),
];
const executablePath = candidates.find((p) => p && existsSync(p));
assert.ok(executablePath, 'Set MEDIA_TEST_BROWSER to a Chromium executable.');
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
  mock = await consoleServer(root, 0, config, assets);
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1366, height: 940 } });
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
  await page.goto(mock.url);
  await page.getByText('还没有接口配置。', { exact: false }).waitFor();
  assert.equal(page.url(), `${origin}/`);
  await page.goto('about:blank');
  await page.goto(`${mock.url}/studio`);
  await page.getByRole('heading', { name: '接口配置', exact: true }).waitFor();
  assert.equal(await page.getByRole('navigation').getByRole('button').count(), 4);
  assert.equal(await button('测试接口').getAttribute('aria-pressed'), 'true');
  assert.equal(page.url(), `${origin}/`);
  assert.ok(await button('检查并测试').isDisabled());
  await capture('studio-empty');
  await button('去配置接口').click();
  await button('能力总览').click();
  await button('编辑接口配置').click();
  await page.getByRole('heading', { name: '添加接口' }).waitFor();
  const field = (name) => page.getByLabel(name, { exact: true });
  const template = field('接口模板');
  const ability = (name) =>
    page.getByRole('group', { name: '媒体能力' }).getByRole('button', { name, exact: true });
  assert.equal(await page.getByRole('textbox', { name: '接口配置 JSON' }).count(), 0);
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
  page.once('dialog', (d) => d.dismiss());
  await button('填入表单').click();
  assert.equal(await field('默认模型 ID').inputValue(), 'keep-me');
  assert.equal(await field('API Key').inputValue(), 'temporary');
  page.once('dialog', (d) => d.accept());
  await button('填入表单').click();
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
  page.once('dialog', (d) => d.accept());
  await button('重置').click();
  await template.selectOption('gemini');
  assert.match(await field('API 基础地址').inputValue(), /googleapis/);
  assert.equal(await field('最多参考图数').inputValue(), '4');
  await field('最多参考图数').selectOption('2');
  await page.getByText('JSON · 自定义图片模板 · 最多 2 张参考图', { exact: true }).waitFor();
  assert.equal(await field('请求头名称').inputValue(), 'x-goog-api-key');
  assert.equal(await field('API Key').getAttribute('type'), 'password');
  page.once('dialog', (d) => {
    assert.match(d.message(), /未保存/);
    return d.accept();
  });
  await template.selectOption('custom');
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
  await field('默认模型 ID').fill('pending');
  await button('测试接口').click();
  await button('表单配置').click();
  assert.equal(await field('默认模型 ID').inputValue(), 'pending');
  await button('能力总览').click();
  await button('接口配置').click();
  assert.equal(await field('默认模型 ID').inputValue(), 'pending');
  page.once('dialog', (d) => d.dismiss());
  await button('高级 JSON').click();
  assert.equal(await field('默认模型 ID').inputValue(), 'pending');
  const externalForm = { ...both, history_days: 16 };
  await writeFile(config, JSON.stringify(externalForm));
  await button('保存接口').click();
  await page.getByRole('alert').filter({ hasText: '其他进程' }).waitFor();
  assert.deepEqual(await readConfig(), externalForm);
  await button('刷新工作区').click();
  await page.getByText('草稿已保留', { exact: false }).waitFor();
  page.once('dialog', (d) => d.accept());
  await button('还原当前配置').click();
  await button('编辑 runway').click();
  page.once('dialog', (d) => d.accept());
  await button('删除接口').click();
  await page.getByText('已删除 runway', { exact: false }).waitFor();
  assert.deepEqual(Object.keys((await readConfig()).profiles), ['my_api']);
  page.once('dialog', (d) => d.accept());
  await button('删除接口').click();
  await page.getByText('已删除 my_api', { exact: false }).waitFor();
  assert.ok(!existsSync(config));
  await button('高级 JSON').click();
  const editor = page.getByRole('textbox', { name: '接口配置 JSON' });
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
  page.once('dialog', (modal) => modal.accept());
  await button('载入示例').click();
  const example = JSON.parse(await editor.inputValue());
  await editor.fill('{');
  await button('校验并保存').click();
  await page.getByRole('alert').filter({ hasText: 'JSON 格式有误' }).waitFor();
  assert.ok(!existsSync(config));
  await editor.fill(JSON.stringify(example));
  await button('校验并保存').click();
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
  await button('接口配置').click();
  await button('高级 JSON').click();
  const draft = { ...example, history_days: 8 };
  await editor.fill(JSON.stringify(draft));
  await button('测试接口').click();
  assert.equal(await field('测试能力').locator('option').count(), 8);
  for (const a of ['image', 'edit', 'image_video', 'video', 'speech', 'music', 'audio']) {
    await field('测试能力').selectOption(a);
    assert.equal(await field('选择本机参考图').count(), ['edit', 'image_video'].includes(a) ? 1 : 0);
    assert.equal(await field('朗读文本').count(), a === 'speech' ? 1 : 0);
    if (a === 'image_video') await capture('test-video');
  }
  await button('高级 JSON').click();
  assert.deepEqual(JSON.parse(await editor.inputValue()), draft);
  await button('任务与用量').click();
  await page.getByText('暂无待恢复任务。').waitFor();
  await button('接口配置').click();
  assert.deepEqual(JSON.parse(await editor.inputValue()), draft);
  const external = { ...example, history_days: 45 };
  await writeFile(config, JSON.stringify(external));
  await button('校验并保存').click();
  await page.getByRole('alert').filter({ hasText: '其他进程' }).waitFor();
  await button('刷新工作区').click();
  await page.getByText('草稿已保留', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(await editor.inputValue()), draft);
  page.once('dialog', (modal) => modal.accept());
  await button('还原当前配置').click();
  assert.deepEqual(JSON.parse(await editor.inputValue()), external);
  await editor.fill(JSON.stringify(draft));
  await button('校验并保存').click();
  await page.getByText('配置已保存。', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(await readFile(`${config}.bak`, 'utf8')), external);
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
  const delayed = await pendingModels.promise;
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
  await field('素材标签').selectOption('选片');
  assert.equal(await page.locator('.asset-row').count(), 1);
  await field('素材标签').selectOption('');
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
  await slowUpload.promise;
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
  await page.route('**/api/state', (route) => route.abort('failed'), { times: 1 });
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
  await page.route('**/api/state', (route) => route.abort('failed'), { times: 1 });
  finishUpload.resolve();
  await running.getByText('已保存', { exact: true }).waitFor();
  assert.match(await running.innerText(), /\.png/);
  assert.equal(calls.length, confirmedCount);
  assert.equal(variations.filter((v) => v.prompt === 'slow upload').length, 1);
  await capture('saved-after-refresh');
  const savedName = (await running.innerText()).match(/\d{14}-[a-f0-9-]+\.png/)?.[0];
  assert.ok(savedName);
  await page.locator('table .asset-source').filter({ hasText: savedName }).first().waitFor({
    state: 'attached',
    timeout: 10000,
  });
  await button('项目素材').click();
  await page.getByText(savedName, { exact: true }).click();
  const sourcePanel = page.getByRole('region', { name: '生成来源' });
  await sourcePanel.getByText('外部上传').waitFor();
  assert.match(await sourcePanel.innerText(), /image-photo-v3/);
  assert.ok(!(await sourcePanel.innerText()).includes('slow upload'));
  await capture('asset-origin-mobile');
  await button('关闭预览').click();
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('能力总览').click();
  await page
    .locator('tbody tr')
    .filter({ hasText: '图生图' })
    .filter({ hasText: 'image-photo-v3' })
    .waitFor();
  const overrides = await readConfig();
  overrides.budget = { daily_usd: 2, monthly_usd: 20 };
  const bridge = overrides.profiles.form_bridge;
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
  try {
    for (let i = 0; i < 11; i++) {
      const job = await store.begin(
        root,
        {
          value: 'local-only',
          output: root,
          action: 'image',
          profile: 'form_bridge',
          model: 'bridge-test',
          kind: i === 1 ? 'download' : 'poll',
          endpoint: '',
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
  await button('任务与用量').click();
  await page.getByRole('heading', { name: '共享预算' }).waitFor();
  const receipts = page.getByRole('list', { name: '待恢复任务' });
  const taskRows = receipts.getByRole('listitem');
  await receipts.waitFor();
  assert.equal(await taskRows.count(), 10);
  await button('下一页').click();
  assert.equal(await taskRows.count(), 1);
  assert.ok((await receipts.innerText()).includes(workflowCode));
  assert.match(await receipts.innerText(), /media_run_workflow/);
  await button('上一页').click();
  await field('筛选任务').selectOption('in_use');
  await page.getByText('没有符合筛选条件的任务。').waitFor();
  await field('筛选任务').selectOption('download');
  assert.equal(await taskRows.count(), 1);
  assert.match(await receipts.innerText(), /media_get_task/);
  await field('筛选任务').selectOption('workflow');
  assert.equal(await taskRows.count(), 1);
  assert.match(await receipts.innerText(), /recover_only/);
  assert.match(await receipts.innerText(), /到期/);
  assert.equal(await receipts.getByRole('progressbar').getAttribute('value'), '42');
  await capture('workflow');
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('workflow-mobile');
  await field('筛选任务').selectOption('pending');
  assert.equal(await taskRows.count(), 10);
  assert.match(await receipts.innerText(), /已生成，待取件/);
  assert.doesNotMatch(await receipts.innerText(), /65%/);
  await field('筛选任务').selectOption('all');
  await page.setViewportSize({ width: 1290, height: 900 });
  await capture('budget');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('budget-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('接口配置').click();
  await button('表单配置').click();
  await button('系统设置').click();
  assert.equal(await field('每日上限（美元）').inputValue(), '2');
  await field('单次上限（美元）').fill('0.075');
  await field('单次最多生成图片').fill('2');
  await capture('settings');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('settings-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('保存设置').click();
  await page.getByText('系统设置已保存。', { exact: true }).waitFor();
  overrides.budget.per_request_usd = 0.075;
  overrides.budget.max_count = 2;
  await button('编辑 form_bridge').click();
  await button('复制接口').click();
  assert.equal(await field('接口名称').inputValue(), 'form_bridge_2');
  assert.equal(await field('API Key').inputValue(), '');
  assert.deepEqual(await readConfig(), overrides);
  page.once('dialog', (d) => d.accept());
  await button('高级 JSON').click();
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
  await field('接口配置 JSON').fill(JSON.stringify(missing));
  await field('服务商预设').selectOption('mengma');
  page.once('dialog', (d) => d.accept());
  await button('预览预设更新').click();
  const updatedDraft = JSON.parse(await field('接口配置 JSON').inputValue());
  assert.equal(updatedDraft.profiles.mengma.images.from_image.transport, 'multipart');
  assert.equal(updatedDraft.profiles.mengma.images.generate.path, 'custom');
  assert.deepEqual(updatedDraft.profiles.mengma.auth, { type: 'none' });
  assert.deepEqual(await readConfig(), overrides);
  assert.equal(calls.length, before);
  assert.deepEqual(errors, []);
  console.log(
    'PASS | image-to-image via MCP and UI | reordering and reuse | confirmation | no retry after 524 | single upload across reloads | model selection | routing + polling | local mock | configuration and conflicts | desktop + mobile',
  );
} finally {
  finishUpload.resolve();
  provider.closeAllConnections();
  provider.close();
  await browser?.close();
  mock?.server.closeAllConnections();
  mock?.server.close();
  await rm(base, { recursive: true, force: true, maxRetries: 4 });
}
