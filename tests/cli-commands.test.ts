import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { starter } from '../src/core/config.js';
import { sandbox } from './support.js';

const mocks = vi.hoisted(() => ({
  serve: vi.fn(async () => {}),
  httpServer: vi.fn(async () => ({})),
  consoleServer: vi.fn(async () => ({ url: 'http://127.0.0.1:4321/#private-token' })),
  selfTest: vi.fn(async () => 'PASS'),
  question: vi.fn(async (_message: string) => ''),
  setSecret: vi.fn(async () => {}),
}));

vi.mock('../src/server.js', () => ({ serve: mocks.serve, httpServer: mocks.httpServer }));
vi.mock('../src/console.js', () => ({ consoleServer: mocks.consoleServer }));
vi.mock('../src/self-test.js', () => ({ selfTest: mocks.selfTest }));
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question: mocks.question, close: vi.fn() }),
}));
vi.mock('../src/core/credentials.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/credentials.js')>();
  return { ...actual, setSecret: mocks.setSecret };
});

// 临时修改流的 isTTY 属性，并在测试结束时恢复。
function setTTY(stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean) {
  const previous = Object.getOwnPropertyDescriptor(stream, 'isTTY');
  Object.defineProperty(stream, 'isTTY', { value, configurable: true });
  return () => {
    if (previous) Object.defineProperty(stream, 'isTTY', previous);
    else Reflect.deleteProperty(stream, 'isTTY');
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const fn of Object.values(mocks)) fn.mockClear();
});

describe('CLI commands and interactive prompts', () => {
  it('starts the stdio, console and HTTP servers and runs the offline self-test', async () => {
    const { root, config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main(['serve'])).toBe(0);
    expect(mocks.serve).toHaveBeenCalledTimes(1);
    expect(await main(['console', '--root', root, '--port', '0'])).toBe(0);
    expect(mocks.consoleServer).toHaveBeenCalledWith(root, 0);
    expect(log.mock.calls.flat().join(' ')).toContain('http://127.0.0.1:4321/#private-token');
    expect(await main(['serve-http', '--root', root, '--port', '0'])).toBe(1);
    expect(await main(['serve-http', '--root', root])).toBe(0);
    expect(mocks.httpServer).toHaveBeenCalledWith(root, 8787);
    expect(errors.mock.calls.flat().join(' ')).toContain('http://127.0.0.1:8787/mcp');
    expect(await main(['self-test'])).toBe(0);
    expect(mocks.selfTest).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat().join(' ')).toContain('PASS');
  });
  it('asks for the base URL and model interactively when stdin is a terminal', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const restore = setTTY(process.stdin, true);
    try {
      mocks.question
        .mockResolvedValueOnce('https://example.org/v1')
        .mockResolvedValueOnce('interactive-model');
      expect(await main(['init', '--profile', 'studio', '--auth', 'none'])).toBe(0);
      expect(mocks.question.mock.calls.map((call) => call[0])).toEqual([
        'API base URL including version prefix > ',
        'Model identifier > ',
      ]);
      expect(JSON.parse(await readFile(config, 'utf8'))).toMatchObject({
        default: 'studio',
        profiles: {
          studio: {
            base_url: 'https://example.org/v1',
            model: 'interactive-model',
            auth: { type: 'none' },
          },
        },
      });
      // 缺少参数且无法交互时失败，不覆盖已有配置。
      restore();
      expect(await main(['init', '--profile', 'second'])).toBe(1);
    } finally {
      restore();
    }
  });
  it('rejects conflicting initialization flags and missing sources', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(['init', '--preset', 'openai', '--from', 'examples/basic.json'])).toBe(1);
    expect(await main(['init', '--from', join(config, 'missing.json')])).toBe(1);
    expect(await main(['worker'])).toBe(1);
    expect(await main(['export-profile', '--profile', 'studio', '--write', 'x.json'])).toBe(1);
    await writeFile(config, JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none')));
    expect(await main(['export-profile', '--profile', 'missing', '--write', 'x.json'])).toBe(1);
  });
  it('reads hidden secrets in a private terminal and handles editing and cancellation', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    await writeFile(config, JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'bearer')));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const restoreIn = setTTY(process.stdin, true);
    const restoreErr = setTTY(process.stderr, true);
    const stdin = process.stdin as NodeJS.ReadStream & {
      setRawMode?: (mode: boolean) => void;
      resume?: () => void;
      pause?: () => void;
    };
    const original = {
      setRawMode: stdin.setRawMode,
      resume: stdin.resume,
      pause: stdin.pause,
      isRaw: stdin.isRaw,
    };
    const setRawMode = vi.fn();
    stdin.setRawMode = setRawMode;
    stdin.resume = vi.fn();
    stdin.pause = vi.fn();
    stdin.isRaw = false;
    const waitForListener = async () => {
      for (let i = 0; i < 100 && stdin.listenerCount('data') === 0; i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(stdin.listenerCount('data')).toBeGreaterThan(0);
    };
    try {
      const accepted = main(['set-key', '--profile', 'studio']);
      await waitForListener();
      stdin.emit('data', Buffer.from('abc\x7fdef\n'));
      expect(await accepted).toBe(0);
      expect(mocks.setSecret).toHaveBeenCalledWith('studio', expect.anything(), 'abdef');
      expect(setRawMode).toHaveBeenCalledWith(true);
      expect(setRawMode).toHaveBeenLastCalledWith(false);
      const cancelled = main(['set-key']);
      await waitForListener();
      stdin.emit('data', Buffer.from('\x03'));
      expect(await cancelled).toBe(1);
      expect(mocks.setSecret).toHaveBeenCalledTimes(1);
    } finally {
      stdin.setRawMode = original.setRawMode;
      stdin.resume = original.resume;
      stdin.pause = original.pause;
      stdin.isRaw = original.isRaw;
      restoreIn();
      restoreErr();
    }
  });
});
