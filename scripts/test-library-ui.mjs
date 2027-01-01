import assert from 'node:assert/strict';
import { readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { checkPlayback } from './test-preview.mjs';
import { waitForMock, waitForStep } from './ui-support.mjs';

async function checkTouchGallery(browser, url) {
  const mobile = await browser.newPage({
    locale: 'en-US',
    colorScheme: 'dark',
    viewport: { width: 320, height: 690 },
    hasTouch: true,
    isMobile: true,
  });
  mobile.setDefaultTimeout(7000);
  const origin = new URL(url).origin;
  try {
    await mobile.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await mobile.goto(`${url}/library`);
    const tap = (name) => mobile.getByRole('button', { name, exact: true }).tap();
    await tap('Grid view');
    await tap('Blur images');
    const tile = mobile.locator('.asset-gallery .asset-item').first();
    await tile.locator('img').evaluate((img) => img.decode());
    const select = tile.locator('.asset-select');
    assert.ok(await select.evaluate((el) => getComputedStyle(el).opacity === '1'));
    assert.ok((await select.boundingBox()).width >= 24);
    if (process.env.MEDIA_TEST_SHOTS)
      await mobile.screenshot({ path: join(process.env.MEDIA_TEST_SHOTS, 'gallery-touch-en.png') });
    await select.tap();
    assert.equal(await select.isChecked(), true);
    assert.equal(await tile.locator('.asset-thumb.concealed').count(), 1);
    await tile.locator('.asset-thumb').tap();
    assert.equal(await mobile.locator('.preview-dialog[open]').count(), 0);
    assert.equal(await tile.locator('img').evaluate((img) => getComputedStyle(img).filter), 'none');
    await tile.locator('.asset-row').tap();
    await mobile.getByRole('link', { name: 'Download original' }).waitFor();
    await tap('Next asset');
    await tap('Previous asset');
    const firstName = await tile.locator('strong').innerText();
    await mobile.keyboard.press('ArrowRight');
    await mobile.getByRole('button', { name: 'Previous asset' }).and(mobile.locator(':enabled')).waitFor();
    await mobile.keyboard.press('ArrowLeft');
    await mobile.getByRole('heading', { name: firstName, exact: true }).waitFor();
    await tap('Close preview');
    await mobile.locator('.preview-dialog').waitFor({ state: 'hidden' });
    assert.equal(await select.isChecked(), true);
    await tap('List view');
    const row = mobile.locator('.asset-rows .asset-item').first();
    await row.locator('.asset-thumb img').evaluate((img) => img.decode());
    assert.equal(await mobile.locator('.asset-columns').isVisible(), false);
    assert.ok(await row.locator('.asset-size').isVisible());
    assert.ok(await row.locator('time').isVisible());
    assert.equal(await row.locator('.asset-select').isChecked(), true);
    assert.equal(await row.locator('.asset-thumb.concealed').count(), 0);
    await tap('Blur images');
    await tap('Blur images');
    await row.locator('.asset-thumb.concealed').tap();
    assert.equal(await mobile.locator('.preview-dialog[open]').count(), 0);
    assert.equal(await row.locator('.asset-thumb.concealed').count(), 0);
    if (process.env.MEDIA_TEST_SHOTS)
      await mobile.screenshot({ path: join(process.env.MEDIA_TEST_SHOTS, 'list-touch-en.png') });
    await row.locator('.asset-thumb').tap();
    await mobile.getByRole('link', { name: 'Download original' }).waitFor();
    await tap('Close preview');
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    await mobile.close();
  }
}

async function checkNavigation({ page, button, loadedAssets, capture }) {
  const sidebar = page.locator('.sidebar');
  const expanded = await sidebar.boundingBox();
  await button('收起侧边栏').click();
  assert.ok((await sidebar.boundingBox()).width < expanded.width);
  await page.keyboard.press('Control+k');
  const search = page.getByRole('combobox', { name: '搜索页面' });
  await search.fill('没有这页');
  await page.getByText('没有匹配的页面').waitFor();
  await search.fill('接口');
  await search.press('ArrowDown');
  await page.getByRole('option', { name: '测试接口', selected: true }).waitFor();
  await search.press('Escape');
  await button('快速跳转').click();
  await search.fill('素材');
  await capture('quick-jump', false);
  await search.press('Enter');
  await search.waitFor({ state: 'hidden' });
  await loadedAssets();
  assert.equal(await button('项目素材').getAttribute('aria-current'), 'page');
  await button('展开侧边栏').click();
  await button('网格视图').click();
  await button('模糊保护').click();
  await button('能力总览').click();
  await button('项目素材').click();
  await loadedAssets();
  assert.equal(await button('网格视图').getAttribute('aria-pressed'), 'true');
  assert.equal(await button('模糊保护').getAttribute('aria-pressed'), 'true');
  const image = page.locator('.asset-gallery img').first();
  await image.evaluate((img) => img.decode());
  assert.match(await image.evaluate((img) => getComputedStyle(img).filter), /blur/);
  const box = await page.locator('.asset-gallery .asset-row').first().boundingBox();
  assert.ok(Math.abs(box.width - box.height) < 1);
  await capture('library-grid-private', false);
  const tiles = page.locator('.asset-gallery .asset-row');
  const first = tiles.first();
  const second = tiles.nth(1);
  await first.locator('.asset-thumb').click();
  assert.equal(await page.locator('.preview-dialog[open]').count(), 0);
  assert.equal(await first.locator('img').evaluate((img) => getComputedStyle(img).filter), 'none');
  assert.equal(await second.locator('.asset-thumb.concealed').count(), 1);
  await first.click();
  await page.getByRole('link', { name: '下载原图' }).waitFor();
  await button('关闭预览').click();
  await button('瀑布流视图').click();
  await second.press('Enter');
  assert.equal(await page.locator('.preview-dialog[open]').count(), 0);
  assert.equal(await second.locator('.asset-thumb.concealed').count(), 0);
  await second.press('Enter');
  await page.getByRole('link', { name: '下载原图' }).waitFor();
  await button('关闭预览').click();
  await button('模糊保护').click();
  await button('音频').click();
  await page.getByText('没有符合筛选条件的素材。', { exact: true }).waitFor();
  await button('清除筛选').click();
  await loadedAssets();
}

async function checkGallery({ page, button, loadedAssets, capture }, savedName, portraitName, portrait) {
  const gallery = page.locator('.asset-gallery');
  const card = (name) => gallery.locator('.asset-row').filter({ hasText: name });
  assert.equal(await button('瀑布流视图').getAttribute('aria-pressed'), 'true');
  await page.setViewportSize({ width: 1290, height: 900 });
  await page.getByLabel(`选择 ${savedName}`, { exact: true }).check();
  assert.ok(await page.getByLabel('全选', { exact: true }).evaluate((el) => el.indeterminate));
  await button('网格视图').click();
  assert.equal(await gallery.locator('.asset-select:checked').count(), 1);
  await button('列表视图').click();
  const list = page.locator('.asset-rows');
  const row = list.locator('.asset-item').first();
  const preview = row.locator('.asset-thumb img');
  await preview.evaluate((img) => img.decode());
  assert.ok((await list.locator('.asset-thumb img').count()) < 120);
  const photo = await preview.boundingBox();
  const caption = await row.locator('.asset-caption').boundingBox();
  const checkbox = await row.locator('.asset-select').boundingBox();
  assert.ok(photo.width >= 56 && photo.height === photo.width);
  assert.ok(checkbox.x + checkbox.width <= photo.x && photo.x + photo.width <= caption.x);
  const headings = list.locator('.asset-columns span');
  await headings.first().waitFor();
  const columns = ['.asset-name', '.asset-format', '.asset-size', 'time', '.asset-action'];
  for (const [i, selector] of columns.entries()) {
    const heading = await headings.nth(i).boundingBox();
    const cell = await row.locator(selector).boundingBox();
    assert.ok(Math.abs(heading.x - cell.x) < 1, `${selector} should align with its heading`);
    assert.ok(cell.x + cell.width <= heading.x + heading.width + 1);
  }
  const width = (await row.boundingBox()).width;
  assert.ok((await row.locator('time').boundingBox()).x > (await row.boundingBox()).x + width * 0.6);
  const portraitRow = list.locator('.asset-row').filter({ hasText: portraitName });
  const portraitThumb = portraitRow.locator('.asset-thumb');
  await portraitThumb.scrollIntoViewIfNeeded();
  await portraitThumb.locator('img').evaluate((img) => img.decode());
  assert.deepEqual(await portraitThumb.locator('img').boundingBox(), await portraitThumb.boundingBox());
  await row.scrollIntoViewIfNeeded();
  assert.equal(await list.locator('.asset-select:checked').count(), 1);
  await capture('asset-list', false);
  await preview.click();
  await page.getByRole('link', { name: '下载原图' }).waitFor();
  await button('关闭预览').click();
  await button('瀑布流视图').click();
  await loadedAssets();
  assert.equal(await gallery.locator('.asset-select:checked').count(), 1);
  await button('取消选择').click();
  const thumb = card(portraitName).locator('img');
  await thumb.scrollIntoViewIfNeeded();
  await thumb.evaluate((img) => img.decode());
  const [w, h] = await thumb.evaluate((img) => [img.naturalWidth, img.naturalHeight]);
  assert.ok(w <= 520 && h <= 900 && h === 2 * w);
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.asset-gallery .asset-row')].slice(0, 8);
    if (!cards.every((card) => card.querySelector('img')?.naturalWidth)) return false;
    const boxes = cards.map((card) => card.getBoundingClientRect());
    return boxes.every((box, i) =>
      boxes
        .slice(i + 1)
        .every((other) => box.right <= other.left || other.right <= box.left || box.bottom <= other.top),
    );
  });
  assert.ok((await gallery.locator('img').count()) < 120);
  await capture('asset-gallery', false);
  const columnCount = async (width) => {
    await page.setViewportSize({ width, height: 1080 });
    return gallery.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  };
  for (const width of [760, 1070]) {
    const before = await columnCount(width);
    assert.ok((await columnCount(width + 1)) >= before, `Lost a column after ${width}px`);
  }
  assert.ok((await columnCount(1920)) >= 6, 'Use wide screens for more full-size thumbnails');
  await capture('asset-gallery-wide', false);
  await page.setViewportSize({ width: 1290, height: 900 });
  await thumb.click();
  const details = page.locator('dialog.image-details[open]');
  await details.getByText('800 × 1600', { exact: true }).waitFor();
  await details.getByText('没有可用的提示词记录。', { exact: true }).waitFor();
  const stage = await details.locator('.asset-stage').boundingBox();
  const info = await details.locator('.asset-info').boundingBox();
  assert.ok(stage.x + stage.width <= info.x + 1);
  await capture('asset-details', false);
  // Blob 链接触发下载，无需等待页面导航。只给浏览器处理首次下载留出额外时间。
  const original = details.getByRole('link', { name: '下载原图' });
  const originalUrl = await original.getAttribute('href');
  const downloadTimeout = 60_000;
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: downloadTimeout }),
    original.click({ noWaitAfter: true, timeout: downloadTimeout }),
  ]);
  assert.equal(download.url(), originalUrl);
  assert.equal(download.suggestedFilename(), portraitName);
  // download 事件只表示已开始，path() 等待落盘时不受页面默认超时约束。
  const file = await waitForStep(download.path(), 'original image download to finish', downloadTimeout);
  assert.deepEqual(await readFile(file), portrait);
  await waitForStep(download.delete(), 'original image download cleanup', downloadTimeout);
  console.log('PASS | original image download | URL, filename and bytes');
  const draft = details.locator('.tag-editor input');
  await draft.fill('未保存');
  await draft.press('ArrowLeft');
  assert.equal(await details.getAttribute('aria-label'), portraitName);
  await button('下一项').click();
  assert.notEqual(await details.getAttribute('aria-label'), portraitName);
  assert.notEqual(await draft.inputValue(), '未保存');
  await page.keyboard.press('ArrowLeft');
  await details.getByText('800 × 1600', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), '未保存');
  await details.locator('img').click();
  const viewer = page.locator('dialog.image-viewer[open]');
  const scale = viewer.locator('.viewer-scale');
  const image = viewer.locator('img');
  const fit = parseInt(await scale.innerText(), 10);
  assert.ok(fit > 0 && fit < 100);
  await button('放大').click();
  assert.ok(parseInt(await scale.innerText(), 10) > fit);
  await button('缩小').click();
  assert.equal(await scale.innerText(), `${fit}%`);
  await button('原始大小').click();
  assert.equal(await scale.innerText(), '100%');
  assert.equal((await image.boundingBox()).height, 1600);
  const canvas = viewer.locator('.viewer-canvas');
  await canvas.hover();
  await page.mouse.down();
  await page.mouse.move(640, 300);
  await page.mouse.up();
  await page.waitForFunction(() =>
    document.querySelector('.viewer-canvas img').style.transform.includes('px, -'),
  );
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(() => parseInt(document.querySelector('.viewer-scale').textContent, 10) > 100);
  await button('向右旋转').click();
  const rotated = await image.boundingBox();
  assert.ok(rotated.width > rotated.height);
  await capture('asset-viewer', false);
  await button('向左旋转').click();
  await button('适应窗口').click();
  assert.equal(await scale.innerText(), `${fit}%`);
  await page.keyboard.press('1');
  assert.equal(await scale.innerText(), '100%');
  await page.keyboard.press('0');
  assert.equal(await scale.innerText(), `${fit}%`);
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'hidden' });
  await details.waitFor();
  await button('关闭预览').click();
  await details.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.waitForFunction(() => {
    const [first, second] = document.querySelectorAll('.asset-gallery .asset-row');
    const a = first.getBoundingClientRect();
    const b = second.getBoundingClientRect();
    return a.y === b.y && a.right < b.left && b.right <= innerWidth;
  });
  await capture('asset-gallery-mobile', false);
}

export async function checkLibrary(
  { page, button, capture, readConfig, root, loadedAssets },
  { output, name, savedName, url },
) {
  // 追加超过一页的素材，验证分批加载（首屏 120 项，加载更多后显示全部）。
  const filler = await readFile(join(output, name));
  const portrait = await sharp({ create: { width: 800, height: 1600, channels: 3, background: '#a44e32' } })
    .png()
    .toBuffer();
  const square = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#ffc866' } })
    .png()
    .toBuffer();
  const fillerTime = new Date('2026-12-01T00:00:00Z');
  await Promise.all(
    Array.from({ length: 121 }, async (_, i) => {
      const file = join(output, `20261227${String(i).padStart(6, '0')}-aabbccdd-aaa-1.png`);
      await writeFile(file, i === 0 ? portrait : i % 3 ? filler : square);
      await utimes(file, fillerTime, fillerTime);
    }),
  );
  await page.setViewportSize({ width: 1290, height: 900 });
  await checkNavigation({ page, button, loadedAssets, capture });
  await page.getByText(savedName, { exact: true }).waitFor();
  assert.equal(await page.locator('.asset-row').count(), 120);
  await checkGallery(
    { page, button, loadedAssets, capture },
    savedName,
    '20261227000000-aabbccdd-aaa-1.png',
    portrait,
  );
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
  assert.equal(await button('清除所选标签').count(), 0);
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
  // 在第二页保存标签后，保留已加载的素材、跨页选择和相邻项导航。
  const rows = page.locator('.asset-row');
  const loaded = await rows.count();
  const last = await rows.last().locator('strong').innerText();
  const beforeLast = await rows
    .nth(loaded - 2)
    .locator('strong')
    .innerText();
  await page.getByLabel(`选择 ${savedName}`, { exact: true }).check();
  await rows.last().click();
  await page.locator('.tag-editor input').fill('第二页');
  await button('保存标签').click();
  await page.getByText('标签已保存。', { exact: true }).waitFor();
  await loadedAssets();
  assert.equal(await rows.count(), loaded, 'Saving a tag should keep the loaded pages');
  await button('上一项').click();
  const details = page.locator('.image-details[open]');
  assert.equal(await details.getAttribute('aria-label'), beforeLast);
  await button('下一项').click();
  assert.equal(await details.getAttribute('aria-label'), last);
  assert.equal(await details.locator('.tag-editor input').inputValue(), '第二页');
  await page.keyboard.press('ArrowLeft');
  await details.getByRole('heading', { name: beforeLast, exact: true }).waitFor();
  await page.keyboard.press('ArrowRight');
  await details.getByRole('heading', { name: last, exact: true }).waitFor();
  await button('关闭预览').click();
  assert.equal(await page.locator('.asset-select:checked').count(), 1);
  await button('取消选择').click();
  await button('#第二页').click();
  await loadedAssets();
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  await page.locator('.tag-editor input').fill('');
  await button('保存标签').click();
  await page.getByText('标签已保存。', { exact: true }).waitFor();
  await button('关闭预览').click();
  await loadedAssets();
  assert.equal(await rows.count(), 0);
  await button('清除筛选').click();
  await loadedAssets();
  assert.equal(await button('#第二页').count(), 0);
  await page.getByText(savedName, { exact: true }).click();
  const sourcePanel = page.getByRole('region', { name: '生成来源' });
  const prompt = page.getByRole('region', { name: '提示词' });
  await prompt.getByText('slow upload', { exact: true }).waitFor();
  // 测试复制时不触碰操作系统剪贴板。
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.copiedPrompt = value;
        },
      },
    });
  });
  try {
    await button('复制提示词').click();
    await button('已复制').waitFor();
    assert.equal(await page.evaluate(() => window.copiedPrompt), 'slow upload');
  } finally {
    await page.evaluate(() => {
      delete navigator.clipboard;
      delete window.copiedPrompt;
    });
  }
  const mobileBody = page.locator('.image-details .asset-detail-body');
  assert.ok(await mobileBody.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await button('查看大图').click();
  await capture('asset-viewer-mobile', false);
  assert.ok(
    await page.locator('.viewer-tools').evaluate((el) => el.getBoundingClientRect().right <= innerWidth),
  );
  await button('关闭大图').click();
  await prompt.waitFor();
  await sourcePanel.getByText('外部上传').waitFor();
  assert.match(await sourcePanel.innerText(), /image-photo-v3/);
  assert.ok(!(await sourcePanel.innerText()).includes('slow upload'));
  await capture('asset-origin-mobile', false);
  // 在素材预览弹窗中编辑本地标签，保存后列表同步显示。
  await page.locator('.tag-editor input').fill('界面标签, 选片');
  await button('保存标签').click();
  await page.getByText('标签已保存。', { exact: true }).waitFor();
  await button('关闭预览').click();
  await page.getByText('界面标签 · 选片', { exact: true }).waitFor();
  await button('#界面标签').click();
  await loadedAssets();
  assert.equal(await page.locator('.asset-row').count(), 1);
  await button('#界面标签').click();
  await loadedAssets();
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
  await checkTouchGallery(page.context().browser(), url);
  await checkPlayback(page, root, await readConfig());
  return tailName;
}
