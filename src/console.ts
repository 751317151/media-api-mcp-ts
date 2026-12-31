import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHandler } from './console-routes.js';
import { configPath } from './core/config.js';
import { requireThat, setTranslator } from './core/errors.js';
import { translate } from './core/locale.js';
import { listenLoopback } from './core/loopback.js';
import { forgetWebdavSession } from './core/webdav-settings.js';
import { workspace } from './core/workspace.js';
import { Gateway } from './gateway.js';
import { GalleryIndex } from './media/gallery.js';
import { WebDavAutoSync } from './webdav-auto.js';

// 让 core/errors 的 fail/requireThat 在控制台请求中按当前请求语言输出。
setTranslator(translate);

export async function consoleServer(
  project: string,
  port = 0,
  path = configPath(),
  assets = join(import.meta.dirname, 'web'),
) {
  requireThat(project && Number.isInteger(port) && port >= 0 && port < 65536, '请提供 --root 和有效端口。');
  const root = await workspace(project, { config: path });
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`);
  const gateway = new Gateway();
  const roots = [pathToFileURL(root).href];
  const auto = new WebDavAutoSync(path);
  const index = new GalleryIndex();
  const server = createServer(createHandler({ root, path, assets, expected, gateway, roots, auto, index }));
  const boundPort = await listenLoopback(server, port);
  server.once('close', () => {
    index.clear();
    auto.stop();
    forgetWebdavSession(path);
  });
  await auto.check();
  return { server, url: `http://127.0.0.1:${boundPort}/#${token}` };
}
