import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { listenLoopback } from '../src/core/loopback.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const address = { address: '127.0.0.1', family: 'IPv4', port: 5060 };
it('rebinds a random port blocked by fetch before exposing the loopback URL', async () => {
  const server = createServer((_req, res) => res.end('ready'));
  const close = vi.fn();
  server.on('close', close);
  vi.spyOn(server, 'address').mockReturnValueOnce(address);
  try {
    const port = await listenLoopback(server);
    expect(close).toHaveBeenCalled();
    expect(port).not.toBe(address.port);
    expect(server.address()).toMatchObject({ address: '127.0.0.1', port });
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('ready');
    const other = createServer();
    await expect(listenLoopback(other, port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(other.listening).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('stops after repeated unusable assignments and releases the listener', async () => {
  const server = createServer();
  const original = server.listeners('listening');
  vi.spyOn(server, 'address').mockReturnValue(address);
  await expect(listenLoopback(server)).rejects.toThrow('Loopback unavailable.');
  expect(server.listening).toBe(false);
  expect(server.listeners('listening')).toEqual(original);
});
