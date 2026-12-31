import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { waitForMock } from './ui-support.mjs';

export async function checkStudio(
  { page, button, field, openStudio, capture, calls, loadedAssets },
  { output, name, variations, slowUpload, finishUpload, mock },
) {
  await openStudio();
  assert.equal(await field('接口与模型').inputValue(), JSON.stringify(['form_bridge', 'image-photo-v3']));
  assert.ok(await button('检查并测试').isDisabled());
  await capture('studio');
  await field('提示词').fill('保留第一张的构图，参考第二张的色调');
  await button('从项目素材选择').click();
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
  return { savedName, requestId, confirm, running };
}
