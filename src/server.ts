import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { configPath } from './core/config.js';
import { MiB, requireThat, VERSION } from './core/errors.js';
import { workspace } from './core/workspace.js';
import { Gateway } from './gateway.js';
import { toolList } from './tools.js';
import { WebDavAutoSync } from './webdav-auto.js';

/** The low-level SDK lets the same strict, redacted validator serve both transports. */
export function createMcp(gateway = new Gateway(), fixedRoots?: string[], ready?: Promise<void>) {
  const server = new Server(
    { name: 'media_api', version: VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Use media_status and media_list_models first. Use the current project_dir. Discover generated media with media_list_assets and check calls offline with media_validate_request. Submit only explicitly authorized prompts and local files. Generation may incur charges. Never automatically repeat submissions or switch providers. Find outstanding receipts with media_list_tasks. Use media_get_task or media_recover for existing work. Never pass keys as tool arguments.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolList }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    await ready;
    let roots = fixedRoots;
    const needsRoots = params.name !== 'media_list_models' && params.name !== 'media_usage';
    if (!roots && needsRoots && server.getClientCapabilities()?.roots) {
      try {
        roots = (await server.listRoots({}, { timeout: 5000, signal })).roots.map((r) => r.uri);
      } catch {
        return {
          isError: true,
          content: [{ type: 'text', text: 'MCP roots unavailable. Reconnect your client.' }],
          structuredContent: { submitted: false },
        };
      }
    }
    return gateway.call(params.name, params.arguments ?? {}, { roots, signal });
  });
  return server;
}
export async function serve() {
  const auto = new WebDavAutoSync(configPath());
  // 保持 stdio 握手可用，首次工具调用才等待启动检查完成。
  const server = createMcp(undefined, undefined, auto.check());
  server.onclose = () => auto.stop();
  await server.connect(new StdioServerTransport());
  process.stdin.once('end', () => {
    void server.close();
  });
}
/** One trusted workspace on loopback. Each stateless request shares the same concurrency budget. */
export async function httpServer(root: string, port: number, token = process.env.MEDIA_API_HTTP_TOKEN) {
  requireThat(
    token && /^[!-~]{32,4096}$/.test(token),
    'Set a private MEDIA_API_HTTP_TOKEN of at least 32 ASCII characters.',
  );
  requireThat(
    root && Number.isInteger(port) && port >= 0 && port < 65536,
    'Provide --root and a valid port.',
  );
  const fixed = [pathToFileURL(await workspace(root, {})).href];
  const gateway = new Gateway();
  const expected = Buffer.from(`Bearer ${token}`);
  const auto = new WebDavAutoSync(configPath());
  let ready: Promise<void>;
  const http = createServer(async (req, res) => {
    const reply = (status: number) => {
      res.writeHead(status, { 'Cache-Control': 'no-store' });
      res.end();
    };
    if (req.url !== '/mcp') return reply(404);
    if (
      req.headers.host !== `127.0.0.1:${req.socket.localPort}` ||
      (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)
    )
      return reply(403);
    const given = Buffer.from(req.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return reply(401);
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return reply(405);
    }
    if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) return reply(415);
    const server = createMcp(gateway, fixed, ready);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once('close', () => {
      void server.close();
    });
    try {
      const chunks: Buffer[] = [];
      let count = 0;
      for await (const chunk of req) {
        count += chunk.length;
        if (count > MiB) return reply(413);
        chunks.push(chunk);
      }
      const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      await server.connect(transport);
      await transport.handleRequest(req, res, json);
    } catch {
      if (!res.headersSent) reply(400);
      else res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  http.once('close', () => auto.stop());
  ready = auto.check();
  await ready;
  return http;
}
