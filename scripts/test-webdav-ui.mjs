import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { confirmHelpers, waitForMock } from './ui-support.mjs';

// 使用同一控制台的标签页，分别保留连接、配置和素材编辑状态。
export async function checkWebdavTabs({ page, context, url, config, davState, tailName, capture }) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const { answerConfirm } = confirmHelpers(page);
  const automatic = page.getByRole('checkbox', { name: '自动同步' });
  const readConfig = async () => JSON.parse(await readFile(config, 'utf8'));
  const initial = await readConfig();
  // 同步关闭时就打开另一页。干净的表单自动更新，密码草稿需明确放弃。
  const peer = await context.newPage();
  const peerButton = (name) => peer.getByRole('button', { name, exact: true });
  const peerPassword = peer.getByLabel('WebDAV 密码', { exact: true });
  await peer.goto(`${url}/settings`);
  await peerButton('WebDAV 同步').click();
  await peerPassword.waitFor();
  assert.ok(!(await peer.getByRole('checkbox', { name: '自动同步' }).isChecked()));
  await button('系统设置').click();
  await button('WebDAV 同步').click();
  await automatic.check();
  await button('保存 WebDAV 设置').click();
  await page.getByText('WebDAV 连接已保存。', { exact: true }).waitFor();
  // 重新启用同步只自动拉取。关闭期间保存在本机的变更由用户主动推送。
  await button('立即同步').click();
  await page.getByText('已上传配置到 WebDAV。', { exact: true }).waitFor();
  await page.getByText('已与远端同步。', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(davState.text), initial);
  await peer.getByRole('checkbox', { name: '自动同步', checked: true }).waitFor();
  await peerPassword.fill('peer-draft');
  // 旧连接的测试即使成功，也不能在接收连接变更通知之后显示成功提示。
  const testing = Promise.withResolvers();
  const finishTest = Promise.withResolvers();
  await peer.route(
    '**/api/webdav/test',
    async (route) => {
      testing.resolve();
      await finishTest.promise;
      await route.fulfill({ json: { exists: true } });
    },
    { times: 1 },
  );
  try {
    await peerButton('测试连接').click();
    await waitForMock(testing, 'WebDAV connection test');
    await automatic.uncheck();
    await button('保存 WebDAV 设置').click();
    await peer.getByRole('alert').filter({ hasText: 'WebDAV 连接已在其他页面更改' }).waitFor();
  } finally {
    finishTest.resolve();
  }
  await peer.locator('.webdav-panel .spin').waitFor({ state: 'hidden' });
  assert.equal(await peer.getByText('连接成功，已找到远端文件。').count(), 0);
  assert.equal(await peerPassword.inputValue(), 'peer-draft');
  for (const label of [
    '保存 WebDAV 设置',
    '测试连接',
    '清除连接',
    '立即同步',
    '从 WebDAV 拉取',
    '上传到 WebDAV',
  ])
    assert.ok(await peerButton(label).isDisabled());
  await peerButton('刷新 WebDAV 状态').click();
  await confirmHelpers(peer).answerConfirm('放弃修改', false);
  assert.equal(await peerPassword.inputValue(), 'peer-draft');
  await peerButton('刷新 WebDAV 状态').click();
  await confirmHelpers(peer).answerConfirm('放弃修改');
  await peerPassword.waitFor();
  assert.equal(await peerPassword.inputValue(), '');
  assert.ok(!(await peer.getByRole('checkbox', { name: '自动同步' }).isChecked()));
  await button('立即同步').click();
  await page.getByText('两端版本一致，本次无需传输。', { exact: true }).waitFor();
  // 延迟远端 GET，在传输完成前编辑两份草稿，确保后台拉取不会覆盖输入。
  const latest = { ...initial, max_concurrency: 12 };
  davState.text = JSON.stringify(latest);
  davState.etag = '"another-device"';
  const versionBefore = davState.version;
  const pulling = Promise.withResolvers();
  const finishPull = Promise.withResolvers();
  davState.beforeGet = () => {
    pulling.resolve();
    return finishPull.promise;
  };
  const peerDraft = JSON.stringify({ ...initial, max_concurrency: 10 });
  try {
    await automatic.check();
    await button('保存 WebDAV 设置').click();
    await waitForMock(pulling, 'automatic WebDAV pull');
    await peerButton('高级 JSON').click();
    await peer.getByLabel('完整配置 JSON').fill(peerDraft);
    await peerButton('通用设置').click();
    await peer.getByLabel('进程并发数').fill('11');
  } finally {
    finishPull.resolve();
    delete davState.beforeGet;
  }
  await button('系统设置').click();
  await button('通用设置').click();
  await page.waitForFunction(
    () => document.querySelector('input[aria-label="进程并发数"]')?.value === '12',
  );
  assert.equal(davState.version, versionBefore);
  assert.deepEqual(await readConfig(), latest);
  await peer.getByText('这些设置已变化，草稿已保留。', { exact: false }).waitFor({ timeout: 12000 });
  assert.equal(await peer.getByLabel('进程并发数').inputValue(), '11');
  assert.ok(await peerButton('保存设置').isDisabled());
  await peerButton('高级 JSON').click();
  await peer.getByText('磁盘配置已变化，草稿已保留。', { exact: false }).waitFor();
  assert.equal(await peer.getByLabel('完整配置 JSON').inputValue(), peerDraft);
  assert.ok(await peerButton('校验并保存').isDisabled());
  await page.getByLabel('进程并发数').fill('13');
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
  await button('系统设置').click();
  await button('WebDAV 同步').click();
  await button('立即同步').click();
  await button('处理同步冲突').click();
  await page.getByText('两端都已修改。自动同步已暂停，请选择保留哪一份配置。', { exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('sync-conflict-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  assert.equal((await readConfig()).max_concurrency, 14);
  assert.equal(JSON.parse(davState.text).max_concurrency, 15);
  await peerButton('处理同步冲突').waitFor({ timeout: 12000 });
  davState.modified = 'Fri, 01 Jan 2027 03:14:32 GMT';
  await button('从 WebDAV 拉取').click();
  await page
    .locator('.confirm-fact')
    .filter({ hasText: '远端备份时间' })
    .filter({ hasText: /:32/ })
    .waitFor();
  await answerConfirm('拉取');
  await page.getByText('已从 WebDAV 拉取配置。', { exact: true }).waitFor();
  await peerButton('处理同步冲突').waitFor({ state: 'hidden' });
  assert.equal(await button('处理同步冲突').count(), 0);
  assert.equal(await page.getByText('两端都已修改。', { exact: false }).count(), 0);
  assert.equal((await readConfig()).max_concurrency, 15);
  assert.equal(await peer.getByLabel('完整配置 JSON').inputValue(), peerDraft);
  await peerButton('WebDAV 同步').click();
  await automatic.uncheck();
  await button('保存 WebDAV 设置').click();
  await page.getByText('WebDAV 连接已保存。', { exact: true }).waitFor();
  await peer.getByText('自动同步已关闭，仅手动上传或拉取。').waitFor();
  await peer.getByText('拉取成功', { exact: true }).waitFor();
  // 同一工作区的后台通知不能重置另一页的素材选择或批量标签草稿。
  const library = await context.newPage();
  await library.goto(url);
  await library.getByRole('button', { name: '项目素材', exact: true }).click();
  const librarySearch = library.getByPlaceholder('按文件名筛选');
  await librarySearch.fill('aabbccdd');
  await library.getByText(tailName, { exact: true }).waitFor();
  const selection = library.getByLabel(`选择 ${tailName}`, { exact: true });
  await selection.check();
  const tagInput = library.getByLabel('批量标签', { exact: true });
  await tagInput.fill('未提交');
  const refreshed = library.waitForResponse('**/api/state?paged=1');
  const uploaded = page.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().endsWith('/api/webdav'),
  );
  davState.modified = 'invalid date';
  await button('上传到 WebDAV').click();
  await page.locator('.confirm-fact').filter({ hasText: '服务器未提供有效的修改时间' }).waitFor();
  await answerConfirm('上传');
  await refreshed;
  await peer.getByText('上传成功', { exact: true }).waitFor();
  assert.equal(await librarySearch.inputValue(), 'aabbccdd');
  assert.ok(await selection.isChecked());
  assert.equal(await tagInput.inputValue(), '未提交');
  // 重放延迟到达的上传响应。在此期间另一页已保存更新，不能把并发数回退到 15。
  const previous = await (await uploaded).json();
  assert.equal(previous.config.max_concurrency, 15);
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(
    '**/api/webdav',
    async (route) => {
      pending.resolve();
      await release.promise;
      await route.fulfill({ json: previous });
    },
    { times: 1 },
  );
  try {
    await button('上传到 WebDAV').click();
    await answerConfirm('上传');
    await waitForMock(pending, 'delayed WebDAV response');
    await library.getByRole('button', { name: '系统设置', exact: true }).click();
    await library.getByLabel('进程并发数').fill('16');
    await library.getByRole('button', { name: '保存设置', exact: true }).click();
    await library.getByText('系统设置已保存。', { exact: true }).waitFor();
    await page.waitForFunction(
      () => document.querySelector('input[aria-label="进程并发数"]')?.value === '16',
    );
  } finally {
    release.resolve();
  }
  await page.getByText('已上传配置到 WebDAV。', { exact: true }).waitFor();
  await button('通用设置').click();
  assert.equal(await page.getByLabel('进程并发数').inputValue(), '16');
  await button('WebDAV 同步').click();
  await library.close();
  await button('清除连接').click();
  await answerConfirm('清除连接');
  await peer.getByText('未配置', { exact: true }).waitFor();
  assert.equal(await peer.getByLabel('WebDAV 地址', { exact: true }).inputValue(), '');
  await peer.close();
}
