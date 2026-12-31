import assert from 'node:assert/strict';
import { readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkPlayback } from './test-preview.mjs';
import { waitForMock } from './ui-support.mjs';

export async function checkLibrary(
  { page, button, capture, readConfig, root, loadedAssets },
  { output, name, savedName },
) {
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
  // 首屏中的文件消失后，按排序键续读仍能找到原来的第 121 项。
  const tailName = '20261227000120-aabbccdd-aaa-1.png';
  assert.equal(await page.getByText(tailName, { exact: true }).count(), 0);
  await selectAll.check();
  await rm(join(output, '20261227000000-aabbccdd-aaa-1.png'));
  await button('加载更多').click();
  await page.getByText(tailName, { exact: true }).waitFor();
  assert.equal(await page.locator('.library-more').count(), 0);
  assert.equal(await page.locator('.asset-select:checked').count(), 120);
  await button('刷新素材列表').click();
  await loadedAssets();
  assert.equal(await page.locator('.asset-row').count(), 120);
  assert.equal(await page.locator('.asset-select:checked').count(), 0);
  assert.equal(await button('刷新素材列表').count(), 0);
  await page.getByText(tailName, { exact: true }).waitFor();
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
  return tailName;
}
