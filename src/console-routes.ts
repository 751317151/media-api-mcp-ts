import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { quoteOptions, testSubmission } from './console-image.js';
import {
  activity,
  Conflict,
  consoleInput,
  gallery,
  LockBusy,
  restore,
  revision,
  source,
  state,
  update,
  webdavPull,
  webdavPush,
  webdavStatus,
} from './console-state.js';
import { loadConfig, type Medium, outputFor, parseConfig, resolveModel } from './core/config.js';
import { IMAGE_LIMIT, MiB, Problem, requireThat, safeError } from './core/errors.js';
import { localeFrom, localize, runWithLocale, translate } from './core/locale.js';
import { outputFolder } from './core/workspace.js';
import type { Gateway } from './gateway.js';
import { mediaName } from './media/catalog.js';
import { inspectFile, inspectImage } from './media/files.js';
import { effectiveDuration } from './providers/adapter.js';
import { modelLookup, providerModels } from './providers/models.js';
import { presetConfig, presets } from './providers/presets.js';
import { LimitError, quoteRequest } from './tasks/limits.js';
import { provenance } from './tasks/provenance.js';
import { submissionStatus } from './tasks/submissions.js';
import { inputs } from './tools.js';

type ByteRange = { start: number; end: number };
// 解析单个 Range 请求头（bytes=start-end、bytes=start- 或 bytes=-suffix）。
// 未携带 Range 返回 undefined；语法无效或范围超出文件大小时返回 'invalid'，由调用方响应 416。
function parseRange(header: string | undefined, size: number): ByteRange | 'invalid' | undefined {
  if (header === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || size === 0) return 'invalid';
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size)
    return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

export type ConsoleHandlerOptions = {
  root: string;
  path: string;
  assets: string;
  expected: Buffer;
  gateway: Gateway;
  roots: string[];
};

// 创建控制台 HTTP 请求处理器：负责安全响应头、来源校验、鉴权、路由分发和错误映射。
export function createHandler({ root, path, assets, expected, gateway, roots }: ConsoleHandlerOptions) {
  let saving = false;
  let generating = false;
  return async (req: IncomingMessage, res: ServerResponse) => {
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
    // 用 pathname 匹配路由，允许在私有链接的 # 之前附加 ?lang=en 等查询参数。
    const route = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    return runWithLocale(localeFrom(req.headers['x-media-locale']), async () => {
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
        if (route === '/api/activity' && req.method === 'GET')
          return respond(200, await activity(root, path));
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
          if (generating)
            return respond(409, {
              error: translate('已有测试请求正在处理，请等本次任务完成。'),
            });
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
        if (route === '/api/tags' && req.method === 'POST') {
          const parsed = z
            .strictObject({
              asset_id: inputs.media_get_asset.shape.asset_id,
              tags: inputs.media_set_asset_tags.shape.tags,
            })
            .safeParse(await consoleInput(req, 4096));
          requireThat(parsed.success, '标签格式无效。');
          const result = await gateway.call('media_set_asset_tags', parsed.data, {
            config: path,
            roots,
          });
          const content = result.structuredContent as Record<string, unknown> | undefined;
          if (result.isError) {
            const errors = Array.isArray(content?.errors) ? content.errors : [];
            return respond(400, { error: String(errors[0] ?? '') || translate('保存标签失败。') });
          }
          return respond(200, content ?? {});
        }
        if (route === '/api/tags/batch' && req.method === 'POST') {
          const parsed = z
            .strictObject({
              asset_ids: z.array(inputs.media_get_asset.shape.asset_id).min(1).max(100),
              tags: inputs.media_set_asset_tags.shape.tags,
            })
            .safeParse(await consoleInput(req, 16 * 1024));
          requireThat(parsed.success, '标签格式无效。');
          const results = [];
          for (const asset_id of [...new Set(parsed.data.asset_ids)]) {
            const result = await gateway.call(
              'media_set_asset_tags',
              { asset_id, tags: parsed.data.tags },
              { config: path, roots },
            );
            const content = result.structuredContent as Record<string, unknown> | undefined;
            if (result.isError) {
              const errors = Array.isArray(content?.errors) ? content.errors : [];
              return respond(400, { error: String(errors[0] ?? '') || translate('保存标签失败。') });
            }
            results.push(content ?? {});
          }
          return respond(200, { items: results });
        }
        if (route === '/api/cancel' && req.method === 'POST') {
          const query = z
            .strictObject({ task_id: inputs.media_cancel_task.shape.task_id })
            .safeParse(await consoleInput(req, 1024));
          requireThat(query.success, '任务 ID 无效。');
          const result = await gateway.call(
            'media_cancel_task',
            { task_id: query.data.task_id },
            { config: path, roots },
          );
          const content = result.structuredContent as Record<string, unknown> | undefined;
          if (result.isError) {
            const errors = Array.isArray(content?.errors) ? content.errors : [];
            return respond(400, {
              error: String(errors[0] ?? '') || translate('取消任务失败。'),
            });
          }
          return respond(200, content ?? {});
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
        if (route === '/api/webdav' && req.method === 'GET') return respond(200, await webdavStatus(path));
        if (route === '/api/webdav' && req.method === 'POST') {
          if (saving) throw new Conflict();
          saving = true;
          try {
            const parsed = z
              .strictObject({
                action: z.enum(['push', 'pull']),
                revision: z.string(),
                force: z.boolean().optional(),
              })
              .safeParse(await consoleInput(req, 2048));
            requireThat(parsed.success, 'WebDAV 请求格式无效。');
            if (parsed.data.action === 'push') {
              const webdav = await webdavPush(path, parsed.data.revision, !!parsed.data.force);
              return respond(200, { ...(await state(root, path)), webdav });
            }
            await webdavPull(path, parsed.data.revision);
            return respond(200, { ...(await state(root, path)), webdav: await webdavStatus(path) });
          } finally {
            saving = false;
          }
        }
        if (route === '/api/config/restore' && req.method === 'POST') {
          if (saving) throw new Conflict();
          saving = true;
          try {
            await restore(req, path);
            return respond(200, await state(root, path));
          } finally {
            saving = false;
          }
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
        if (route === '/api/files' && req.method === 'GET') {
          const params = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
          const kind = params.get('kind') || undefined;
          const sort = params.get('sort') || undefined;
          const count = (key: string) => {
            const raw = params.get(key);
            if (raw === null) return undefined;
            const value = Number(raw);
            requireThat(Number.isInteger(value) && value >= 0, '素材筛选参数无效。');
            return value;
          };
          requireThat(
            !kind || kind === 'image' || kind === 'video' || kind === 'audio',
            '素材筛选参数无效。',
          );
          requireThat(
            !sort || sort === 'newest' || sort === 'largest' || sort === 'name',
            '素材筛选参数无效。',
          );
          if (!existsSync(path))
            return respond(200, { items: [], total: 0, all_total: 0, next_offset: null, tags: [] });
          return respond(
            200,
            await gallery(root, await loadConfig(path), path, {
              query: params.get('query') ?? undefined,
              kind: kind as Medium | undefined,
              tag: params.get('tag') || undefined,
              sort: sort as 'newest' | 'largest' | 'name' | undefined,
              offset: count('offset'),
              limit: count('limit'),
            }),
          );
        }
        const match = /^\/api\/preview\/(image|audio|video)\/([^/]+)$/.exec(route);
        if (req.method === 'GET' && match?.[2] && mediaName(match[2], match[1] as Medium)) {
          const kind = match[1] as Medium;
          const out = await outputFolder(root, outputFor(await loadConfig(path), kind), false);
          const file = join(out, match[2]);
          const st = await lstat(file);
          requireThat(st.isFile() && st.size <= 96 * MiB, '预览不可用，请在项目中打开原文件。');
          let original: Buffer | undefined;
          if (kind === 'image') {
            requireThat(st.size <= IMAGE_LIMIT, '图片超过 24 MiB，无法预览。');
            original = await readFile(file);
            res.setHeader('X-Image-Revision', createHash('sha256').update(original).digest('hex'));
          }
          const info = original ? await inspectImage(original, true) : await inspectFile(file, kind, true);
          res.setHeader('Accept-Ranges', 'bytes');
          if (info.preview) {
            // 图片预览是服务端生成的小尺寸 JPEG，直接在内存缓冲区上支持分段请求。
            const data = Buffer.from(info.preview, 'base64');
            const range = parseRange(req.headers.range, data.length);
            if (range === 'invalid') {
              res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
              res.end();
              return;
            }
            res.setHeader('Content-Type', 'image/jpeg');
            if (range) {
              res.writeHead(206, {
                'Content-Range': `bytes ${range.start}-${range.end}/${data.length}`,
                'Content-Length': range.end - range.start + 1,
              });
              res.end(data.subarray(range.start, range.end + 1));
              return;
            }
            res.setHeader('Content-Length', data.length);
            res.writeHead(200);
            res.end(data);
            return;
          }
          // 音视频直接流式读取原文件，支持 Range 以便浏览器拖动进度条。
          const range = parseRange(req.headers.range, st.size);
          if (range === 'invalid') {
            res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
            res.end();
            return;
          }
          res.setHeader('Content-Type', info.mime);
          const stream = range ? createReadStream(file, range) : createReadStream(file);
          stream.on('error', () => res.destroy());
          res.once('close', () => stream.destroy());
          if (range) {
            res.writeHead(206, {
              'Content-Range': `bytes ${range.start}-${range.end}/${st.size}`,
              'Content-Length': range.end - range.start + 1,
            });
          } else {
            res.setHeader('Content-Length', st.size);
            res.writeHead(200);
          }
          stream.pipe(res);
          return;
        }
        respond(404);
      } catch (error) {
        if (error instanceof LockBusy)
          respond(409, {
            error: localize(
              `配置正在保存，或上次保存异常中断。若确认没有其他进程在写入，可删除 ${error.lockPath} 后重试。`,
              `Configuration is being saved, or the previous save was interrupted. If no other process is writing, delete ${error.lockPath} and retry.`,
            ),
          });
        else if (error instanceof Conflict)
          respond(409, { error: translate('配置已被其他进程修改，请刷新后重试。') });
        else if (error instanceof Problem && error.code === 'webdav_conflict')
          respond(409, { error: error.message, code: 'webdav_conflict' });
        else respond(400, { error: safeError(error) });
      }
    });
  };
}
