import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { waitForMock } from './ui-support.mjs';

export async function checkRouting(
  { page, button, field, ability, capture, readConfig, root, calls },
  { referenceName, provider, catalog, dummy },
) {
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
  catalog.mode = 'error';
  await button('刷新模型').click();
  await page.getByRole('alert').filter({ hasText: 'HTTP 524' }).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('private-error'));
  catalog.mode = 'empty';
  await button('刷新模型').click();
  await page.getByRole('alert').filter({ hasText: '没有返回可用模型' }).waitFor();
  catalog.mode = 'delay';
  await button('获取模型').click();
  await button('获取中…').waitFor();
  assert.ok(await button('获取中…').isDisabled());
  const delayed = await waitForMock(catalog.pending, 'model lookup');
  await field('API Key').fill('changed-key');
  await button('获取模型').waitFor();
  delayed.end('{"data":[{"id":"old-list"}]}');
  catalog.mode = 'normal';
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
  await ability('图生图 / 图片编辑').click();
  assert.equal(await field('图生图 / 图片编辑请求路径').inputValue(), 'images/edits');
  assert.equal(await field('参考图格式').inputValue(), 'multipart');
  await button('选择图生图 / 图片编辑模型').click();
  assert.equal(await field('填入位置').inputValue(), 'image_to_image');
  assert.equal(await field('填入位置').locator('option[value="edit"]').count(), 0);
  await button('image-photo-v3').click();
  await field('图生图 / 图片编辑请求路径').fill('variations');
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
  await button('切换界面语言').click();
  assert.equal(await field('Reference image endpoint').inputValue(), 'shared');
  await capture('reference-config-mobile-en');
  await button('Switch interface language').click();
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('保存接口').click();
  await page.getByRole('status').filter({ hasText: '已保存 form_bridge' }).waitFor();
  const savedImages = (await readConfig()).profiles.form_bridge.images;
  assert.deepEqual(savedImages.edit, savedImages.from_image);
  assert.equal(await field('参考图接口').inputValue(), 'shared');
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
  return { output, name };
}
