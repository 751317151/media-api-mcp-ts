import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

export async function checkConnection({ page, button, capture, system, answerConfirm, config }, { dav }) {
  const davUrl = `http://127.0.0.1:${dav.server.address().port}`;
  const davTarget = `${davUrl}/ui-config.json`;
  const davUrlInput = page.getByLabel('WebDAV 地址', { exact: true });
  const davPath = page.getByLabel('远端文件路径', { exact: true });
  const davUser = page.getByLabel('WebDAV 用户名', { exact: true });
  const davPassword = page.getByLabel('WebDAV 密码', { exact: true });
  const automatic = page.getByRole('checkbox', { name: '自动同步' });
  const encrypted = page.getByRole('checkbox', { name: '加密同步 API 密钥' });
  const secret = page.getByLabel('同步密码', { exact: true });
  const repeated = page.getByLabel('确认同步密码', { exact: true });
  await davUrlInput.waitFor();
  assert.ok(await automatic.isChecked());
  assert.ok(!(await encrypted.isChecked()));
  assert.equal(await secret.count(), 0);
  assert.equal(await page.getByLabel('检查间隔（分钟）').count(), 0);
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
  await encrypted.check();
  assert.equal(await secret.getAttribute('type'), 'password');
  assert.equal(await repeated.getAttribute('type'), 'password');
  assert.equal(await secret.getAttribute('placeholder'), '至少 4 个字符');
  await secret.fill('123');
  await button('保存 WebDAV 设置').click();
  await page.getByRole('alert').filter({ hasText: '同步密码至少需要' }).waitFor();
  await secret.fill('1234');
  await repeated.fill('wrong-confirmation');
  await button('保存 WebDAV 设置').click();
  await page.getByRole('alert').filter({ hasText: '同步密码不一致' }).waitFor();
  await secret.fill('test-sync-only');
  await repeated.fill('test-sync-only');
  await davUser.fill('demo');
  await davPassword.fill('test-sync-only');
  await button('保存 WebDAV 设置').click();
  await page.getByRole('alert').filter({ hasText: '同步密码不能与 WebDAV 密码相同' }).waitFor();
  await davUser.fill('');
  await davPassword.fill('');
  const testRequest = page.waitForRequest('**/api/webdav/test');
  await button('测试连接').click();
  assert.ok(!(await testRequest).postData().includes('test-sync-only'));
  await page.getByRole('status').filter({ hasText: '未找到远端文件' }).waitFor();
  assert.ok(
    await page.evaluate(
      () =>
        ![localStorage, sessionStorage].some((store) => JSON.stringify(store).includes('test-sync-only')),
    ),
  );
  await capture('webdav-encryption-mobile');
  assert.ok(!existsSync(`${config}.webdav-settings.json`));
  await encrypted.uncheck();
  await encrypted.check();
  assert.equal(await secret.inputValue(), '');
  assert.equal(await repeated.inputValue(), '');
  await encrypted.uncheck();
  await automatic.uncheck();
  await button('保存 WebDAV 设置').click();
  await page.getByText(davTarget, { exact: true }).waitFor();
  await page.setViewportSize({ width: 1366, height: 940 });
  await page.reload();
  await system('WebDAV 同步');
  await page.getByText(davTarget, { exact: true }).waitFor();
  assert.equal(await davPath.inputValue(), 'ui-config.json');
  assert.equal(await davPassword.inputValue(), '');
  assert.ok(!(await automatic.isChecked()));
  assert.ok(!(await encrypted.isChecked()));
  await davPath.fill('next.json');
  assert.ok(await button('立即同步').isDisabled());
  assert.ok(await button('从 WebDAV 拉取').isDisabled());
  await button('刷新 WebDAV 状态').click();
  await answerConfirm('放弃修改', false);
  assert.equal(await davPath.inputValue(), 'next.json');
  await button('还原连接').click();
  assert.equal(await davPath.inputValue(), 'ui-config.json');
  await button('接口配置').click();
  assert.equal(await button('上传到 WebDAV').count(), 0);
  assert.equal(await button('默认路由').count(), 0);
  return { davUrl, davTarget, davUrlInput, davPassword };
}
