import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import sharp from 'sharp';
import { starter } from './core/config.js';
import { requireThat, VERSION } from './core/errors.js';
import { toolList } from './tools.js';

export async function selfTest() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'media-ts-check-')));
  const a = join(base, 'project A');
  const b = join(base, 'project B');
  const folder = join(base, 'settings');
  const config = join(folder, 'config.json');
  const calls: string[] = [];
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3863ee' } })
    .png()
    .toBuffer();
  const variation = await sharp(png).negate().png().toBuffer();
  const mock = createServer(async (req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const chunks = [];
    for await (const item of req) chunks.push(item);
    if (req.headers.authorization) {
      res.writeHead(403);
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (
      req.method === 'POST' &&
      req.url === '/v1/images/generations' &&
      JSON.parse(String(Buffer.concat(chunks))).prompt === 'offline self-test'
    )
      res.end(JSON.stringify({ id: 'check' }));
    else if (req.method === 'GET' && req.url === '/v1/tasks/check')
      res.end(JSON.stringify({ status: 'completed', data: [{ b64_json: png.toString('base64') }] }));
    else if (req.method === 'POST' && req.url === '/v1/images/edits') {
      const form = await new Response(Buffer.concat(chunks), {
        headers: { 'Content-Type': req.headers['content-type'] ?? '' },
      })
        .formData()
        .catch(() => undefined);
      const image = form?.get('image');
      if (
        form?.get('prompt') === 'offline variation' &&
        image instanceof File &&
        image.name === 'input-1.png' &&
        Buffer.from(await image.arrayBuffer()).equals(png)
      )
        res.end(JSON.stringify({ data: [{ b64_json: variation.toString('base64') }] }));
      else res.writeHead(400).end();
    } else res.writeHead(400).end();
  });
  const clients: Client[] = [];
  let roots = [a];
  const taskKey = randomBytes(32).toString('base64');
  async function connect() {
    const source = import.meta.url.endsWith('.ts');
    const args = source
      ? ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('cli.ts', import.meta.url))]
      : [fileURLToPath(new URL('cli.js', import.meta.url))];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [...args, 'serve'],
      cwd: base,
      env: { MEDIA_API_CONFIG: config, MEDIA_API_TASK_KEY: taskKey },
    });
    const client = new Client(
      { name: 'media-offline-test', version: VERSION },
      { capabilities: { roots: {} } },
    );
    clients.push(client);
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: roots.map((p) => ({ uri: pathToFileURL(p).href })),
    }));
    await client.connect(transport);
    return client;
  }
  try {
    await Promise.all([a, b, folder].map((dir) => mkdir(dir)));
    await new Promise<void>((resolve, reject) => {
      mock.once('error', reject);
      mock.listen(0, '127.0.0.1', resolve);
    });
    const addr = mock.address();
    requireThat(addr && typeof addr === 'object', 'Loopback unavailable.');
    const cfg = starter(`http://127.0.0.1:${addr.port}/v1`, 'mock', 'studio', 'none');
    Object.assign(cfg.profiles.studio?.images.generate ?? {}, { poll: { path: 'tasks/{id}' } });
    await writeFile(config, JSON.stringify(cfg));
    const first = await connect();
    const { tools } = await first.listTools();
    requireThat(
      tools.length === toolList.length && toolList.every((t) => tools.some((v) => v.name === t.name)),
      'Unexpected tools/list.',
    );
    for (const project of [a, b]) {
      roots = [project];
      const status = await first.callTool({ name: 'media_status', arguments: {} });
      const expected = join(project, 'art_source', 'images');
      requireThat(
        !status.isError &&
          (status.structuredContent as Record<string, unknown>)?.output === expected &&
          !existsSync(expected),
        'MCP roots check failed.',
      );
    }
    roots = [a, b];
    for (const args of [{}, { project_dir: base }]) {
      const invalid = await first.callTool({
        name: 'media_generate_image',
        arguments: { prompt: 'offline self-test', ...args },
      });
      requireThat(invalid.isError, 'Workspace isolation failed.');
    }
    const pending = await first.callTool({
      name: 'media_generate_image',
      arguments: { prompt: 'offline self-test', project_dir: b, wait: false },
    });
    const task_id = (pending.structuredContent as Record<string, unknown>)?.task_id;
    requireThat(!pending.isError && typeof task_id === 'string', 'Local mock submission failed.');
    await first.close();
    roots = [b];
    const second = await connect();
    const done = await second.callTool({ name: 'media_get_task', arguments: { task_id, preview: false } });
    const files = (done.structuredContent as Record<string, unknown>)?.files;
    requireThat(
      !done.isError &&
        Array.isArray(files) &&
        files.length === 1 &&
        files[0].startsWith(join(b, 'art_source', 'images')) &&
        (await readFile(files[0])).equals(png),
      'Media recovery or output mismatch.',
    );
    const image = await second.callTool({
      name: 'media_generate_image',
      arguments: { prompt: 'offline variation', image: relative(b, files[0]), preview: false },
    });
    const outputs = (image.structuredContent as Record<string, unknown>)?.files;
    requireThat(
      !image.isError &&
        Array.isArray(outputs) &&
        outputs.length === 1 &&
        outputs[0] !== files[0] &&
        (await readFile(outputs[0])).equals(variation) &&
        (await readFile(files[0])).equals(png),
      'Image-to-image or original preservation check failed.',
    );
    requireThat(
      calls.join('|') === 'POST /v1/images/generations|GET /v1/tasks/check|POST /v1/images/edits',
      'Unexpected provider request count.',
    );
    return (
      'PASS | ' +
      tools.length +
      ' tools | two MCP roots | restart | image-to-image | 2 mock POSTs + 1 GET | original verified | no external API'
    );
  } finally {
    for (const client of clients) await client.close().catch(() => undefined);
    mock.closeAllConnections();
    mock.close();
    await rm(base, { recursive: true, force: true, maxRetries: 4 });
  }
}
