import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { consoleServer } from '../dist/console.js';
import { starter } from '../dist/core/config.js';
import { seal } from '../dist/core/webdav-secrets.js';
import { updateWebdav, webdavForm } from '../dist/core/webdav-settings.js';
import { createDavMock } from './ui-support.mjs';

// 使用独立的匿名连接、无认证媒体配置和临时解锁，浏览器测试无需访问真实凭据库。
export async function checkUnlock({ context, base, root, assets, shots }) {
  const dav = createDavMock();
  const config = join(base, 'settings', 'unlock.json');
  const passphrase = '山间月色';
  const plain = JSON.stringify(starter('https://example.org/v1', 'unlocked-model', 'remote', 'none'));
  const encrypted = await seal({ passphrase, revisionKey: randomBytes(32) }, plain, []);
  dav.state.text = encrypted;
  dav.state.etag = '"encrypted"';
  dav.state.modified = 'Fri, 01 Jan 2027 02:05:47 GMT';
  let local;
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: '解锁 WebDAV 配置' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    const port = await dav.listen();
    await updateWebdav(
      config,
      {
        url: `http://127.0.0.1:${port}`,
        path: 'ui-config.json',
        user: '',
        revision: (await webdavForm(config)).revision,
        auto_sync: true,
      },
      false,
    );
    local = await consoleServer(root, 0, config, assets);
    // 这台临时控制台使用独立端口，页面只允许访问当前实例。
    await page.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === new URL(local.url).origin) return route.continue();
      errors.push('Unexpected external request');
      return route.abort();
    });
    await page.goto(local.url);
    await dialog.waitFor();
    await dialog
      .locator('.confirm-fact')
      .filter({ hasText: /远端备份时间.*:47/ })
      .waitFor();
    const password = dialog.getByLabel('同步密码', { exact: true });
    const remember = dialog.getByRole('checkbox', { name: '在此设备记住密码' });
    assert.ok(await remember.isChecked());
    assert.equal(await password.getAttribute('type'), 'password');
    await button('显示密码').click();
    assert.equal(await password.getAttribute('type'), 'text');
    await button('隐藏密码').click();
    await page.setViewportSize({ width: 320, height: 680 });
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    if (shots) await page.screenshot({ path: join(shots, 'unlock-mobile.png') });
    await button('稍后处理').click();
    await page.reload();
    await button('查看同步设置').click();
    await button('解锁 WebDAV 配置').waitFor();
    assert.ok(!(await dialog.isVisible()));
    for (const name of ['上传到 WebDAV', '从 WebDAV 拉取', '立即同步'])
      assert.ok(await button(name).isDisabled());
    await button('解锁 WebDAV 配置').click();
    await password.fill('123');
    await button('解锁并同步').click();
    await dialog.getByRole('alert').filter({ hasText: '至少需要 4 个字符' }).waitFor();
    await password.fill('an unrelated wrong password');
    await button('解锁并同步').click();
    await dialog.getByRole('alert').filter({ hasText: '无法解密' }).waitFor();
    assert.equal((await webdavForm(config)).sync_secrets, false);
    await assert.rejects(readFile(config), { code: 'ENOENT' });
    assert.equal(dav.state.text, encrypted);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await button('解锁 WebDAV 配置').click();
    assert.equal(await password.inputValue(), '');
    await remember.uncheck();
    await password.fill(passphrase);
    await button('解锁并同步').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('已与远端同步。', { exact: false }).waitFor();
    assert.ok(await page.getByRole('checkbox', { name: '加密同步 API 密钥' }).isChecked());
    assert.equal(await readFile(config, 'utf8'), plain);
    assert.equal(dav.state.version, 0);
    assert.equal((await webdavForm(config)).temporary, true);
    assert.ok(
      !(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).includes(passphrase),
    );
    await page.reload();
    await page.getByRole('heading', { name: '媒体能力总览', exact: true }).waitFor();
    assert.ok(!(await dialog.isVisible()));
    await new Promise((resolve) => local.server.close(resolve));
    assert.equal((await webdavForm(config)).sync_secrets, false);
    local = await consoleServer(root, 0, config, assets);
    await page.goto(local.url.replace('/#', '/?lang=en#'));
    await page.getByRole('dialog', { name: 'Unlock WebDAV configuration' }).waitFor();
    await button('Not now').click();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    local?.server.closeAllConnections();
    local?.server.close();
    dav.close();
  }
}
