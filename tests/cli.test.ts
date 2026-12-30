import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, registration } from '../src/cli.js';
import { schema, starter } from '../src/core/config.js';
import { selfTest } from '../src/self-test.js';
import { createMcp, httpServer } from '../src/server.js';
import { toolList } from '../src/tools.js';
import { sandbox } from './support.js';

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
