import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { quoteOptions, testSubmission } from './console-image.js';
import {
  CONFIG_LIMIT,
  type Config,
  configPath,
  loadConfig,
  type Medium,
  outputFor,
  parseConfig,
  readConfigText,
  resolveModel,
} from './core/config.js';
import { publishWithSecret } from './core/credentials.js';
import { fail, IMAGE_LIMIT, MiB, requireThat, safeError, VERSION } from './core/errors.js';
import { discard, outputFolder, workspace } from './core/workspace.js';
import { Gateway } from './gateway.js';
import { assetReference, mediaName } from './media/catalog.js';
import { inspectFile, inspectImage } from './media/files.js';
import { effectiveDuration } from './providers/adapter.js';
import { modelLookup, providerModels } from './providers/models.js';
import { presetConfig, presets } from './providers/presets.js';
import { readTags, taskSnapshot } from './tasks/directory.js';
import { balances, LimitError, quoteRequest } from './tasks/limits.js';
import { historyWithAssets, provenance } from './tasks/provenance.js';
import { discover } from './tasks/session.js';
import { readStore, TaskStore, taskPath } from './tasks/store.js';
import { activeRequests, submissionStatus } from './tasks/submissions.js';
import { inputs } from './tools.js';

const revision = (text: string) => createHash('sha256').update(text).digest('hex');
class Conflict extends Error {}

async function source(path: string) {
  try {
    return await readConfigText(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
}
async function state(root: string, path: string) {
  const text = await source(path);
  const base = {
    root,
    config_path: path,
    revision: revision(text),
    version: VERSION,
    credential_input: true,
    request_scope: revision(JSON.stringify([path, root])),
    active_requests: activeRequests(path, root),
  };
  if (!text)
    return {
      ...base,
      config: null,
      models: [],
      receipts: [],
      tasks: [],
      history: { items: [], total: 0, priced: 0, estimated_usd: 0 },
    };
  let original: unknown;
  try {
    original = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    fail('Check local config JSON before opening the console.');
  }
  const cfg = parseConfig(original);
  const info = await discover(cfg, {});
  const tasks = taskSnapshot(path, root);
  return {
    ...base,
    config: original,
    models: info.models,
    receipts: tasks.map((task) => task.task_id).reverse(),
    tasks,
    usage: cfg.budget ? readStore(path, (store) => balances(cfg.budget, store)) : undefined,
    history: await historyWithAssets(path, root, cfg, 100),
  };
}
const writeInput = z.strictObject({
  revision: z.string(),
  config: z.unknown(),
  credential: z.strictObject({ profile: z.string(), secret: z.string() }).optional(),
});
const removeInput = z.strictObject({ revision: z.string(), profile: z.string() });
async function consoleInput(req: IncomingMessage, limit: number): Promise<unknown> {
  requireThat(req.headers['content-type']?.startsWith('application/json'), 'Expected JSON.');
  const chunks = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    requireThat(length <= limit, '请求内容过大。');
    chunks.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail('请求内容不是有效的 JSON。');
  }
}
async function update(req: IncomingMessage, path: string) {
  const parsed = (req.method === 'DELETE' ? removeInput : writeInput).safeParse(
    await consoleInput(req, CONFIG_LIMIT + 10 * 1024),
  );
  requireThat(parsed.success, '配置请求格式无效。');
  const input = parsed.data;
  const cfg = 'config' in input ? parseConfig(input.config) : null;
  const key = 'credential' in input ? input.credential : undefined;
  const next = 'config' in input ? `${JSON.stringify(input.config, null, 2)}\n` : '';
  requireThat(Buffer.byteLength(next) <= CONFIG_LIMIT, 'Configuration exceeds 4 MiB.');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, 'wx', 0o600).catch((e) => {
    if (e.code === 'EEXIST') throw new Conflict();
    throw e;
  });
  const tmp = `${path}.${randomUUID()}.part`;
  const backup = `${tmp}.bak`;
  try {
    await lock.writeFile(String(process.pid));
    const prev = await source(path);
    if (input.revision !== revision(prev)) throw new Conflict();
    if (next) await writeFile(tmp, next, { mode: 0o600, flag: 'wx' });
    if (prev) {
      const prior = await source(`${path}.bak`);
      if (prior)
        try {
          parseConfig(JSON.parse(prior.replace(/^\uFEFF/, '')));
        } catch {
          fail('Existing .bak file is not a media configuration. Move it before saving.');
        }
      if ('profile' in input) {
        const current = await loadConfig(path);
        requireThat(
          Object.keys(current.profiles).length === 1 && current.default === input.profile,
          '仅允许移除当前最后一个接口。',
        );
        if ((await source(path)) !== prev) throw new Conflict();
        await rename(path, `${path}.bak`);
        return;
      }
      await writeFile(backup, prev, { mode: 0o600, flag: 'wx' });
    }
    requireThat(cfg, '未找到要移除的接口。');
    const publish = async () => {
      if (prev) {
        if ((await source(path)) !== prev) throw new Conflict();
        await rename(backup, `${path}.bak`);
        if ((await source(path)) !== prev) throw new Conflict();
        await rename(tmp, path);
      } else {
        await link(tmp, path).catch((e) => {
          if (e.code === 'EEXIST') throw new Conflict();
          throw e;
        });
      }
    };
    if (key) {
      const profile = cfg.profiles[key.profile];
      requireThat(Object.hasOwn(cfg.profiles, key.profile) && profile, '找不到密钥对应的接口。');
      await publishWithSecret(key.profile, profile, key.secret, publish);
    } else await publish();
    if (!cfg.history_days && existsSync(taskPath(path))) {
      const store = new TaskStore(path);
      try {
        store.pruneHistory(0);
      } finally {
        store.close();
      }
    }
  } finally {
    await discard(tmp);
    await discard(backup);
    await lock.close();
    await discard(lockPath);
  }
}
async function gallery(root: string, cfg: Config, config: string) {
  const tags = readTags(config, root);
  const items = [];
  const seen = new Set<string>();
  for (const kind of ['image', 'video', 'audio'] as const) {
    const dir = await outputFolder(root, outputFor(cfg, kind), false);
    if (!existsSync(dir)) continue;
    const names = (await readdir(dir))
      .filter((n) => mediaName(n, kind))
      .sort()
      .reverse()
      .slice(0, 120);
    for (const name of names) {
      const path = join(dir, name);
      if (seen.has(path)) continue;
      seen.add(path);
      const info = await lstat(path).catch(() => null);
      if (info?.isFile())
        items.push({
          name,
          kind,
          path,
          bytes: info.size,
          modified: info.mtimeMs,
          asset_id: assetReference(root, path, kind).asset_id,
          tags: tags.get(assetReference(root, path, kind).asset_id) ?? [],
        });
    }
  }
  return items.sort((a, b) => b.modified - a.modified).slice(0, 120);
}
export async function consoleServer(
  project: string,
  port = 0,
  path = configPath(),
  assets = join(import.meta.dirname, 'web'),
) {
  requireThat(
    project && Number.isInteger(port) && port >= 0 && port < 65536,
    'Provide --root and a valid port.',
  );
  const root = await workspace(project, { config: path });
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`);
  const gateway = new Gateway();
  const roots = [pathToFileURL(root).href];
  let saving = false;
  let generating = false;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    const respond = (status: number, body: unknown = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`))
      return respond(403);
    const route = req.url ?? '';
    try {
      if (req.method === 'GET' && (route === '/' || /^\/assets\/[A-Za-z0-9_-]+\.(js|css)$/.test(route))) {
        const file = route === '/' ? join(assets, 'index.html') : join(assets, 'assets', basename(route));
        const buffer = await readFile(file);
        res.setHeader(
          'Content-Type',
          route === '/'
            ? 'text/html; charset=utf-8'
            : route.endsWith('.js')
              ? 'text/javascript'
              : 'text/css',
        );
        res.end(buffer);
        return;
      }
      const given = Buffer.from(req.headers.authorization ?? '');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return respond(401);
      if (route === '/api/state' && req.method === 'GET') return respond(200, await state(root, path));
      if (route === '/api/provenance' && req.method === 'POST') {
        const result = z
          .strictObject({ asset_id: inputs.media_get_asset.shape.asset_id })
          .safeParse(await consoleInput(req, 2048));
        requireThat(result.success, '素材 ID 无效。');
        return respond(200, await provenance(path, root, await loadConfig(path), result.data.asset_id));
      }
      if (route === '/api/quote' && req.method === 'POST') {
        const raw = await source(path);
        if (!raw || req.headers['if-match'] !== revision(raw)) throw new Conflict();
        const cfg = parseConfig(JSON.parse(raw.replace(/^\uFEFF/, '')));
        const input = quoteOptions.safeParse(await consoleInput(req, 4096));
        requireThat(input.success, '请核对接口和模型。');
        const a = input.data;
        const target = resolveModel(cfg, a.capability, a);
        try {
          return respond(
            200,
            quoteRequest(path, cfg, target, a.n ?? 1, effectiveDuration(target, a.duration)),
          );
        } catch (e) {
          if (e instanceof LimitError)
            return respond(200, { ...e.quote, error_code: e.code, error_field: e.field });
          throw e;
        }
      }
      if (route === '/api/submission' && req.method === 'POST') {
        const query = z
          .strictObject({ request_id: inputs.media_generate_image.shape.request_id.unwrap() })
          .safeParse(await consoleInput(req, 1024));
        requireThat(query.success, '请求 ID 无效。');
        return respond(
          200,
          await submissionStatus(path, root, await loadConfig(path), query.data.request_id),
        );
      }
      if (route === '/api/presets' && req.method === 'GET')
        return respond(200, await presetConfig(presets.join(',')));
      if ((route === '/api/image-to-image' || route === '/api/test') && req.method === 'POST') {
        if (generating) return respond(409, { error: '已有测试请求正在处理，请等本次任务完成。' });
        generating = true;
        const stop = new AbortController();
        const disconnect = () => stop.abort();
        res.once('close', disconnect);
        try {
          const text = await source(path);
          if (!text || req.headers['if-match'] !== revision(text)) throw new Conflict();
          const settings = parseConfig(JSON.parse(text.replace(/^\uFEFF/, '')));
          const { tool, args, files } = await testSubmission(
            req,
            settings,
            root,
            (name) => mediaName(name, 'image'),
            route === '/api/image-to-image',
          );
          if (res.destroyed) return;
          if ((await source(path)) !== text || saving) throw new Conflict();
          const result = await gateway.call(
            tool,
            args,
            { config: path, roots, signal: stop.signal },
            // Once a confirmed POST can incur charges, finish it under the provider timeout
            // even if the browser goes away. Other clients retain their cancellation semantics.
            {
              settings,
              files,
              onDispatch: () => {
                res.off('close', disconnect);
              },
            },
          );
          if (!res.destroyed) respond(200, result.structuredContent);
        } finally {
          generating = false;
        }
        return;
      }
      if (route === '/api/models' && req.method === 'POST') {
        const lookup = modelLookup.safeParse(await consoleInput(req, 16 * 1024));
        requireThat(lookup.success, '请检查接口名称、API 基础地址和认证设置。');
        const text = await source(path);
        if (lookup.data.revision !== revision(text)) throw new Conflict();
        const saved = text ? parseConfig(JSON.parse(text.replace(/^\uFEFF/, ''))) : undefined;
        const stop = new AbortController();
        res.once('close', () => stop.abort());
        if (res.destroyed) return;
        const result = await providerModels(lookup.data, saved, stop.signal);
        if (!res.destroyed) respond(200, result);
        return;
      }
      if (route === '/api/config' && (req.method === 'PUT' || req.method === 'DELETE')) {
        if (saving) throw new Conflict();
        saving = true;
        try {
          await update(req, path);
          return respond(200, await state(root, path));
        } finally {
          saving = false;
        }
      }
      if (route === '/api/files' && req.method === 'GET')
        return respond(200, {
          items: existsSync(path) ? await gallery(root, await loadConfig(path), path) : [],
        });
      const match = /^\/api\/preview\/(image|audio|video)\/([^/]+)$/.exec(route);
      if (req.method === 'GET' && match?.[2] && mediaName(match[2], match[1] as Medium)) {
        const kind = match[1] as Medium;
        const out = await outputFolder(root, outputFor(await loadConfig(path), kind), false);
        const file = join(out, match[2]);
        const st = await lstat(file);
        requireThat(
          st.isFile() && st.size <= 96 * MiB,
          'Preview unavailable. Open the file in your project.',
        );
        let original: Buffer | undefined;
        if (kind === 'image') {
          requireThat(st.size <= IMAGE_LIMIT, '图片超过 24 MiB，无法预览。');
          original = await readFile(file);
          res.setHeader('X-Image-Revision', createHash('sha256').update(original).digest('hex'));
        }
        const info = original ? await inspectImage(original, true) : await inspectFile(file, kind, true);
        const data = info.preview ? Buffer.from(info.preview, 'base64') : await readFile(file);
        res.writeHead(200, { 'Content-Type': info.preview ? 'image/jpeg' : info.mime });
        res.end(data);
        return;
      }
      respond(404);
    } catch (error) {
      if (error instanceof Conflict) respond(409, { error: '配置已被其他进程修改，请刷新后重试。' });
      else respond(400, { error: safeError(error) });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  requireThat(address && typeof address === 'object', 'Failed to start local console.');
  return { server, url: `http://127.0.0.1:${address.port}/#${token}` };
}
