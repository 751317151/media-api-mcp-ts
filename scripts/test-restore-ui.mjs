import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { waitForMock } from './ui-support.mjs';

export async function checkRestore(
  { page, button, field, capture, system, answerConfirm, confirmBox, readConfig, config },
  { davState, davTarget },
) {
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
    await confirmBox().getByText('暂无远端备份', { exact: true }).waitFor();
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
  davState.modified = 'Fri, 01 Jan 2027 01:02:37 GMT';
  await button('上传到 WebDAV').click();
  await confirmBox().locator('.confirm-fact').filter({ hasText: /:37/ }).waitFor();
  await answerConfirm('上传');
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /其他设备修改/);
  assert.match(await confirmBox().locator('.confirm-fact').innerText(), /:37/);
  await answerConfirm('强制上传');
  await page.getByText('已上传配置到 WebDAV。', { exact: true }).waitFor();
  assert.deepEqual(JSON.parse(davState.text), draft);
  assert.equal(await editor.inputValue(), unsavedJson);
  davState.text = switched;
  davState.etag = '"ui-off"';
  davState.modified = 'Fri, 01 Jan 2027 01:02:43 GMT';
  await button('从 WebDAV 拉取').click();
  await confirmBox().getByRole('button', { name: '拉取', exact: true }).click();
  await confirmBox().getByRole('button', { name: '拉取并确认清理' }).waitFor();
  assert.match(await confirmBox().innerText(), /立即清除该配置下所有项目/);
  assert.match(await confirmBox().locator('.confirm-fact').innerText(), /:43/);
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
}
