import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, registration } from '../src/cli.js';
import { schema, starter } from '../src/core/config.js';
import { seal } from '../src/core/webdav-secrets.js';
import { selfTest } from '../src/self-test.js';
import { createMcp, httpServer } from '../src/server.js';
import { TaskStore } from '../src/tasks/store.js';
import { toolList } from '../src/tools.js';
import { davServer, sandbox } from './support.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
function capture() {
  const info = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { info, errors };
}
describe('CLI', () => {
  it('exports one validated profile without key bindings or overwriting and imports it into a new config', async () => {
    const { config, base, root } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    capture();
    expect(await main(['init', '--preset', 'mengma,runway'])).toBe(0);
    const out = join(base, 'copy.json');
    const args = ['export-profile', '--profile', 'mengma', '--write', out];
    expect(await main(args)).toBe(0);
    expect(await main(args)).toBe(1);
    const raw = await readFile(out, 'utf8');
    expect(raw).not.toMatch(/key_env|MENGMA_API_KEY|runway/);
    expect(JSON.parse(raw).profiles.mengma.images.from_image.transport).toBe('multipart');
    vi.stubEnv('MEDIA_API_CONFIG', join(base, 'settings', 'second.json'));
    expect(await main(['init', '--from', out])).toBe(0);
    expect(await main(['worker', '--once', '--root', root])).toBe(0);
  });
  it('combines presets, preserves the first default for each capability and only forwards environment names', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    vi.stubEnv('BFL_API_KEY', 'DO_NOT_SHARE');
    const { info } = capture();
    expect(await main(['init', '--preset', '../other'])).toBe(1);
    expect(await main(['init', '--preset', 'runway', '--model', 'x'])).toBe(1);
    expect(await main(['init', '--preset', 'runway,flux,gemini,elevenlabs'])).toBe(0);
    const cfg = JSON.parse(await readFile(config, 'utf8'));
    expect(cfg.default).toBe('runway');
    expect(cfg.defaults).toMatchObject({
      image: 'flux',
      image_to_image: 'flux',
      edit: 'flux',
      video: 'runway',
      image_video: 'runway',
      speech: 'elevenlabs',
      audio: 'elevenlabs',
      music: 'elevenlabs',
    });
    expect(await main(['client-config', 'codex'])).toBe(0);
    const printed = String(info.mock.calls.at(-1)?.[0]);
    expect(printed).toContain('BFL_API_KEY');
    expect(printed).toContain('MEDIA_API_CONFIG');
    expect(printed).not.toContain('DO_NOT_SHARE');
  });
  it('lets a preset use OS credentials and imports Python configurations without overwriting', async () => {
    const { config, base } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    capture();
    expect(await main(['init', '--preset', 'openai', '--key-store'])).toBe(0);
    const initial = JSON.parse(await readFile(config, 'utf8'));
    expect(initial.profiles.openai.auth).toEqual({ type: 'bearer' });
    expect(await main(['init', '--from', 'examples/basic.json'])).toBe(1);
    const path = join(base, 'copied.json');
    vi.stubEnv('MEDIA_API_CONFIG', path);
    expect(await main(['init', '--from', 'examples/profiles.json'])).toBe(0);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(
      JSON.parse(await readFile('examples/profiles.json', 'utf8')),
    );
  });
  it('initializes without overwriting, validates offline, and never reads a key from stdin pipes', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    const { info, errors } = capture();
    expect(await main(['config-path'])).toBe(0);
    expect(info).toHaveBeenLastCalledWith(config);
    expect(await main(['doctor'])).toBe(1);
    const args = [
      'init',
      '--base-url',
      'http://127.0.0.1:1234/v1',
      '--model',
      'one',
      '--profile',
      'studio',
      '--auth',
      'none',
    ];
    expect(await main(args)).toBe(0);
    const text = await readFile(config, 'utf8');
    expect(JSON.parse(text)).toMatchObject({ default: 'studio' });
    expect(await main(args)).toBe(1);
    expect(await readFile(config, 'utf8')).toBe(text);
    expect(await main(['doctor'])).toBe(0);
    expect(info.mock.calls.flat().join(' ')).toContain('OK');
    expect(await main(['set-key'])).toBe(1);
    expect(await main(['set-key', '--profile', 'unknown'])).toBe(1);
    expect(await main(['--version'])).toBe(0);
    expect(await main(['--help'])).toBe(0);
    expect(await main(['invalid', '--token', 'DO_NOT_ECHO'])).toBe(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('DO_NOT_ECHO');
    const invalid = starter('https://example.org', 'one');
    await writeFile(
      config,
      JSON.stringify({
        ...invalid,
        profiles: { default: { ...invalid.profiles.default, auth: { key_env: 'TEST_NOT_SET_MCP' } } },
      }),
    );
    expect(await main(['doctor'])).toBe(1);
  });
  it('rejects unknown commands, missing arguments and non-interactive prompts', async () => {
    const { config, base } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    capture();
    expect(await main(['bogus'])).toBe(1);
    expect(await main(['init'])).toBe(1);
    expect(await main(['init', '--key-store'])).toBe(1);
    expect(await main(['console'])).toBe(1);
    expect(await main(['serve-http'])).toBe(1);
    expect(await main(['export-profile', '--profile', 'studio', '--write', join(base, 'x.json')])).toBe(1);
    expect(await main(['set-key'])).toBe(1);
    const bearer = starter('https://example.org/v1', 'one', 'studio', 'bearer');
    await writeFile(config, JSON.stringify(bearer));
    expect(await main(['set-key'])).toBe(1);
  });
  it('syncs configuration with WebDAV through the webdav command', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    const { info, errors } = capture();
    expect(await main(['webdav', 'status'])).toBe(0);
    expect(JSON.parse(String(info.mock.calls.at(-1)?.[0]))).toEqual({ configured: false });
    expect(await main(['webdav', 'push'])).toBe(1);
    expect(await main(['webdav', 'other'])).toBe(1);
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    const dav = await davServer({ path: 'config.json' });
    vi.stubEnv('MEDIA_API_WEBDAV_URL', dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_PATH', 'config.json');
    expect(await main(['webdav', 'push'])).toBe(0);
    expect(JSON.parse(dav.state.text ?? '{}')).toEqual(cfg);
    dav.state.text = JSON.stringify({ ...cfg, history_days: 3 });
    dav.state.etag = '"remote"';
    expect(await main(['webdav', 'pull'])).toBe(0);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual({ ...cfg, history_days: 3 });
    // 远端被其他设备修改后，普通上传失败，--force 才会覆盖远端。
    dav.state.text = JSON.stringify({ ...cfg, history_days: 9 });
    dav.state.etag = '"other"';
    expect(await main(['webdav', 'push'])).toBe(1);
    expect(JSON.parse(dav.state.text ?? '{}')).toMatchObject({ history_days: 9 });
    expect(await main(['webdav', 'push', '--force'])).toBe(0);
    expect(JSON.parse(dav.state.text ?? '{}')).toMatchObject({ history_days: 3 });
    dav.state.text = JSON.stringify({ ...cfg, history_days: 0 });
    expect(await main(['webdav', 'pull', '--force'])).toBe(1);
    expect(errors.mock.calls.at(-1)?.[0]).toContain('saved image prompts');
    const token = String(errors.mock.calls.at(-1)?.[0]).match(/--confirm-history ([a-f0-9]{64})/)?.[1];
    expect(token).toBeTruthy();
    expect(JSON.parse(await readFile(config, 'utf8')).history_days).toBe(3);
    const reviewed = dav.state.text;
    dav.state.text = JSON.stringify({ ...cfg, history_days: 9 });
    expect(await main(['webdav', 'pull', '--confirm-history', token ?? ''])).toBe(1);
    expect(errors.mock.calls.at(-1)?.[0]).toMatch(/webdav pull.*review/i);
    expect(JSON.parse(await readFile(config, 'utf8')).history_days).toBe(3);
    dav.state.text = reviewed;
    expect(await main(['webdav', 'pull', '--confirm-history', token ?? ''])).toBe(0);
    expect(JSON.parse(await readFile(config, 'utf8')).history_days).toBe(0);
  });
  it('blocks CLI uploads including --force when the encrypted remote has not been unlocked', async () => {
    const { config } = await sandbox();
    const { info } = capture();
    const text = JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none'));
    const encrypted = await seal(
      { passphrase: 'test password for CLI', revisionKey: randomBytes(32) },
      text,
      [],
    );
    await writeFile(config, text);
    const dav = await davServer({ text: encrypted });
    vi.stubEnv('MEDIA_API_CONFIG', config);
    vi.stubEnv('MEDIA_API_WEBDAV_URL', dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_PATH', 'config.json');
    expect(await main(['webdav', 'status'])).toBe(0);
    expect(JSON.parse(String(info.mock.calls.at(-1)?.[0])).plan).toBe('locked');
    expect(await main(['webdav', 'push'])).toBe(1);
    expect(await main(['webdav', 'push', '--force'])).toBe(1);
    expect(dav.state.text).toBe(encrypted);
    expect(dav.state.puts).toHaveLength(0);
  });
  it('reports a saved WebDAV download when local history cleanup fails', async () => {
    const { config } = await sandbox();
    const { errors } = capture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    const dav = await davServer({ text: JSON.stringify({ ...cfg, history_days: 60 }) });
    vi.stubEnv('MEDIA_API_CONFIG', config);
    vi.stubEnv('MEDIA_API_WEBDAV_URL', dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_PATH', 'config.json');
    new TaskStore(config).close();
    vi.spyOn(TaskStore.prototype, 'pruneHistory').mockImplementationOnce(() => {
      throw Error('PRIVATE_ERROR');
    });
    expect(await main(['webdav', 'pull'])).toBe(1);
    expect(errors.mock.calls.at(-1)?.[0]).toMatch(/configuration saved.*history cleanup/i);
    expect(await readFile(config, 'utf8')).toBe(dav.state.text);
    expect(await readFile(`${config}.bak`, 'utf8')).toBe(JSON.stringify(cfg));
    await expect(readFile(`${config}.webdav.json`)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('registers only the names of active WebDAV settings with Codex', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    const { info } = capture();
    const values = {
      MEDIA_API_WEBDAV_USER: 'private-user',
      MEDIA_API_WEBDAV_PASSWORD: 'private-password',
      MEDIA_API_WEBDAV_PATH: 'private-file.json',
      MEDIA_API_WEBDAV_AUTO_PULL: 'false',
      MEDIA_API_WEBDAV_AUTO_PUSH: '1',
      MEDIA_API_WEBDAV_INTERVAL_MINUTES: '137',
    };
    for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
    expect(await main(['client-config', 'codex'])).toBe(0);
    expect(info.mock.calls.at(-1)?.[0]).not.toContain('MEDIA_API_WEBDAV_');
    vi.stubEnv('MEDIA_API_WEBDAV_URL', 'https://private.example/dav');
    vi.stubEnv('MEDIA_API_WEBDAV_UNKNOWN', 'private-unknown');
    expect(await main(['client-config', 'codex'])).toBe(0);
    const printed = String(info.mock.calls.at(-1)?.[0]);
    for (const name of ['MEDIA_API_WEBDAV_URL', ...Object.keys(values)]) expect(printed).toContain(name);
    expect(printed).not.toMatch(/private|MEDIA_API_WEBDAV_UNKNOWN/);
  });
  it('renders configuration for Codex and generic clients and exports schema', async () => {
    const { base, config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    vi.stubEnv('MEDIA_API_TASK_KEY', undefined);
    const { info } = capture();
    const p = join(base, 'schema.json');
    const json = JSON.parse(registration('json'));
    expect(json.mcpServers.media_api.command).toBe(process.execPath);
    expect(json.mcpServers.media_api.args.at(-1)).toBe('serve');
    const codex = registration('codex', ['MEDIA_API_CONFIG']);
    expect(codex).toContain('tool_timeout_sec = 720');
    for (const item of toolList)
      if (
        item.name.includes('generate') ||
        item.name.includes('edit') ||
        item.name.includes('cancel') ||
        item.name === 'media_run_workflow' ||
        item.name === 'media_set_asset_tags'
      )
        expect(codex).toContain(item.name);
    expect(await main(['client-config', 'codex'])).toBe(0);
    expect(info).toHaveBeenLastCalledWith(codex);
    expect(await main(['client-config', 'other'])).toBe(1);
    expect(await main(['schema', '--write', p])).toBe(0);
    expect(JSON.parse(await readFile(p, 'utf8'))).toEqual(schema());
    expect(await main(['schema'])).toBe(0);
  });
});
describe('actual MCP protocol', () => {
  it('loads WebDAV before the first HTTP tool call on a new device', async () => {
    const { config, root } = await sandbox();
    const text = JSON.stringify(starter('https://studio.example/v1', 'http-sync', 'studio', 'none'));
    const dav = await davServer({ text });
    vi.stubEnv('MEDIA_API_CONFIG', config);
    vi.stubEnv('MEDIA_API_WEBDAV_URL', dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_PATH', 'config.json');
    const token = randomBytes(32).toString('hex');
    const server = await httpServer(root, 0, token);
    const client = new Client({ name: 'test', version: '1.0' });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('no address');
      const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
      const headers = { Authorization: `Bearer ${token}` };
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
      const models = await client.callTool({ name: 'media_list_models', arguments: {} });
      expect(models.structuredContent).toMatchObject({
        models: expect.arrayContaining([expect.objectContaining({ model: 'http-sync' })]),
      });
      expect(await readFile(config, 'utf8')).toBe(text);
      expect(dav.state.puts).toHaveLength(0);
    } finally {
      await client.close();
      server.closeAllConnections();
      server.close();
    }
  });
  it('negotiates stdio while a startup pull is pending and waits for it before listing models', async () => {
    const { config, base } = await sandbox();
    const finish = Promise.withResolvers<void>();
    const text = JSON.stringify(starter('https://studio.example/v1', 'stdio-sync', 'studio', 'none'));
    const dav = await davServer({
      text,
      beforeGet: () => finish.promise,
    });
    const client = new Client({ name: 'test', version: '1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        import.meta.resolve('tsx'),
        fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
        'serve',
      ],
      cwd: base,
      env: {
        MEDIA_API_CONFIG: config,
        MEDIA_API_WEBDAV_URL: dav.url,
        MEDIA_API_WEBDAV_PATH: 'config.json',
      },
    });
    try {
      await client.connect(transport);
      // 请求未到达时及时报告实际调用，仍能进入 finally 关闭子进程并释放临时目录。
      await vi.waitFor(() => expect(dav.state.requests).toContain('GET /config.json'), { timeout: 5000 });
      expect((await client.listTools()).tools).toHaveLength(toolList.length);
      const first = client.callTool({ name: 'media_list_models', arguments: {} });
      // 同一条连接后发的工具清单也应在传输完成前返回。
      await client.listTools();
      await expect(readFile(config, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      finish.resolve();
      expect((await first).structuredContent).toMatchObject({
        models: expect.arrayContaining([expect.objectContaining({ model: 'stdio-sync' })]),
      });
      expect(await readFile(config, 'utf8')).toBe(text);
      expect(dav.state.puts).toHaveLength(0);
    } finally {
      finish.resolve();
      await client.close();
    }
  });
  it('negotiates tools before configuration and refuses an inaccessible roots capability', async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcp();
    const client = new Client({ name: 'test', version: '1.0' }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, () => {
      throw Error('PRIVATE');
    });
    try {
      await server.connect(serverSide);
      await client.connect(clientSide);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(toolList.map((t) => t.name));
      expect(tools.find((t) => t.name === 'media_generate_image')?.inputSchema.required).toEqual([
        'prompt',
      ]);
      const r = await client.callTool({ name: 'media_status', arguments: {} });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain('PRIVATE');
      const status = await client.callTool({ name: 'media_list_models', arguments: {} });
      expect(status.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('serves authenticated Streamable HTTP limited to a fixed root', async () => {
    const { root, config, other } = await sandbox();
    const token = randomBytes(32).toString('hex');
    vi.stubEnv('MEDIA_API_CONFIG', config);
    await writeFile(config, JSON.stringify(starter('https://example.org', 'model', 'studio', 'none')));
    const server = await httpServer(root, 0, token);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('no address');
    const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);
    const headers = { Authorization: `Bearer ${token}` };
    const client = new Client({ name: 'test', version: '1.0' });
    try {
      expect((await fetch(url)).status).toBe(401);
      expect((await fetch(url, { headers: { ...headers, Origin: 'https://other.invalid' } })).status).toBe(
        403,
      );
      expect((await fetch(new URL('/private', url), { headers })).status).toBe(404);
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
      expect((await client.listTools()).tools).toHaveLength(toolList.length);
      const status = await client.callTool({ name: 'media_status', arguments: {} });
      expect(status.structuredContent).toMatchObject({ output: join(root, 'art_source/images') });
      expect(
        (await client.callTool({ name: 'media_status', arguments: { project_dir: other } })).isError,
      ).toBe(true);
      expect(JSON.stringify(status)).not.toContain(pathToFileURL(other).href);
    } finally {
      await client.close();
      server.closeAllConnections();
      server.close();
    }
    await expect(httpServer(root, 0, 'weak')).rejects.toThrow();
  });
  it('rejects invalid Streamable HTTP methods, content types, JSON and oversized bodies', async () => {
    const { root, config } = await sandbox();
    const token = randomBytes(32).toString('hex');
    vi.stubEnv('MEDIA_API_CONFIG', config);
    await writeFile(config, JSON.stringify(starter('https://example.org', 'model', 'studio', 'none')));
    const server = await httpServer(root, 0, token);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('no address');
    const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);
    const headers = { Authorization: `Bearer ${token}` };
    try {
      expect((await fetch(url, { method: 'GET', headers })).status).toBe(405);
      expect(
        (
          await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'text/plain' },
            body: '{}',
          })
        ).status,
      ).toBe(415);
      expect(
        (
          await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: '{',
          })
        ).status,
      ).toBe(400);
      // 流式发送超过 1 MiB 的请求体，服务端应在解析前返回 413。
      const oversized = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"pad":"'));
          controller.enqueue(new Uint8Array(1024 * 1024 + 1).fill(120));
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        },
      });
      expect(
        (
          await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: oversized,
            duplex: 'half',
          } as RequestInit)
        ).status,
      ).toBe(413);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  // Two cold stdio starts and a real polling interval can exceed 15s under parallel coverage.
  it('runs the packaged offline test over a child stdio process', { timeout: 30000 }, async () => {
    const { config } = await sandbox();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    const report = await selfTest();
    expect(report).toContain('PASS');
    expect(report).toContain('image-to-image');
    expect(report).toContain('workflow restart');
    expect(report).toContain('recover_only');
    expect(report).toContain('4 mock POSTs + 2 GETs');
  });
});
