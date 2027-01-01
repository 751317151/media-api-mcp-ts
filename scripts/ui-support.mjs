import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { listenLoopback } from '../dist/core/loopback.js';

export function waitForMock({ promise }, event) {
  return waitForStep(promise, event, 12_000);
}

export async function waitForStep(promise, event, timeout) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// 按环境变量、系统浏览器和 Playwright 自带浏览器顺序查找可用的 Chromium 可执行文件。
export function findBrowser() {
  // 交由 Playwright 选择与当前版本配套的无头浏览器。
  if (process.env.MEDIA_TEST_BROWSER === 'playwright') return undefined;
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
  if (!executablePath) throw new Error('Set MEDIA_TEST_BROWSER to a Chromium executable.');
  return executablePath;
}

// 页面统一确认弹窗（dialog.confirm-dialog）的定位与应答辅助函数。
export function confirmHelpers(page) {
  const confirmBox = () => page.locator('dialog.confirm-dialog[open]');
  const answerConfirm = async (label, accept = true) => {
    await confirmBox().waitFor();
    await confirmBox()
      .getByRole('button', { name: accept ? label : '取消', exact: true })
      .click();
    await confirmBox().waitFor({ state: 'hidden' });
  };
  return { confirmBox, answerConfirm };
}

// 本地模拟 WebDAV：供控制台推送/拉取与冲突处理界面测试使用。
export function createDavMock(path = '/ui-config.json') {
  const state = { text: null, etag: null, version: 0 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url !== path) return res.writeHead(404).end();
    if (req.method === 'HEAD' || req.method === 'GET') {
      if (req.method === 'GET') await state.beforeGet?.();
      if (state.text === null) return res.writeHead(404).end();
      res.writeHead(200, {
        etag: state.etag,
        ...(state.modified ? { 'last-modified': state.modified } : {}),
        'content-length': String(Buffer.byteLength(state.text)),
      });
      return res.end(req.method === 'GET' ? state.text : undefined);
    }
    if (req.method === 'PUT') {
      await state.beforePut?.();
      const ifMatch = req.headers['if-match'];
      const ifNone = req.headers['if-none-match'];
      if (ifNone === '*' && state.text !== null) return res.writeHead(412).end();
      if (ifMatch && ifMatch !== state.etag) return res.writeHead(412).end();
      state.version++;
      state.text = body;
      state.etag = `"ui-${state.version}"`;
      return res.writeHead(201, { etag: state.etag }).end();
    }
    res.writeHead(405).end();
  });
  return {
    server,
    state,
    listen: () => listenLoopback(server),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
