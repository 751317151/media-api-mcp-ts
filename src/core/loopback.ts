import { once } from 'node:events';
import type { Server } from 'node:http';
import { fail } from './errors.js';

// https://fetch.spec.whatwg.org/#port-blocking
// 部分系统从 1024 开始分配动态端口，其中也有浏览器与 Node fetch 不可用的端口。
const restricted = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
]);

// 调用方在绑定完成后再注册服务的 close 清理逻辑。明确指定的端口不可擅自更换。
export async function listenLoopback(server: Server, port = 0) {
  for (let attempt = 0; attempt < 10; attempt++) {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address && typeof address === 'object' && (port || !restricted.has(address.port)))
      return address.port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  fail('Loopback unavailable.');
}
