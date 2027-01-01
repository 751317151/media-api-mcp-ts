import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { quoteOptions, testSubmission } from './console-image.js';
import { createPreviews } from './console-preview.js';
import {
  activity,
  BackupConflict,
  Conflict,
  consoleInput,
  gallery,
  HistoryConfirmation,
  LockBusy,
  restore,
  revision,
  source,
  state,
  syncNow,
  update,
  webdavPull,
  webdavPush,
  webdavStatus,
  webdavUnlock,
  withConfigLock,
} from './console-state.js';
import { loadConfig, type Medium, parseConfig, resolveModel } from './core/config.js';
import { Problem, requireThat, safeError } from './core/errors.js';
import { MAX_TAG_BATCH } from './core/limits.js';
import { localeFrom, localize, runWithLocale, translate } from './core/locale.js';
import { testWebdav, updateWebdav, webdavForm } from './core/webdav-settings.js';
import type { Gateway } from './gateway.js';
import { mediaName } from './media/catalog.js';
import type { GalleryIndex } from './media/gallery.js';
import { effectiveDuration } from './providers/adapter.js';
import { modelLookup, providerModels } from './providers/models.js';
import { presetConfig, presets } from './providers/presets.js';
import { LimitError, quoteRequest } from './tasks/limits.js';
import { historyAssets, provenance } from './tasks/provenance.js';
import { submissionStatus } from './tasks/submissions.js';
import { inputs } from './tools.js';
import type { WebDavAutoSync } from './webdav-auto.js';

const activityInput = z.object({
  status: z.enum(['all', 'pending', 'download', 'in_use', 'workflow']).optional(),
  offset: z.int().min(0).optional(),
  history_offset: z.int().min(0).optional(),
});

export type ConsoleHandlerOptions = {
  root: string;
  path: string;
  assets: string;
  expected: Buffer;
  gateway: Gateway;
  roots: string[];
  auto: WebDavAutoSync;
  index: GalleryIndex;
};

// 创建控制台 HTTP 请求处理器：负责安全响应头、来源校验、鉴权、路由分发和错误映射。
export function createHandler({
  root,
  path,
  assets,
  expected,
  gateway,
  roots,
  auto,
  index,
}: ConsoleHandlerOptions) {
  let saving = false;
  let generating = false;
  const previews = createPreviews(root, path);
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    const respond = (status: number, body: unknown = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`))
      return respond(403);
    // 用 pathname 匹配路由，允许在私有链接的 # 之前附加 ?lang=en 等查询参数。
    const { pathname: route, searchParams: params } = new URL(req.url ?? '/', 'http://127.0.0.1');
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
        const playback = /^\/api\/play\/[a-f0-9]{32}$/.test(route);
        if (playback && req.method === 'GET') {
          await previews.play(req, res, route);
          return;
        }
        const given = Buffer.from(req.headers.authorization ?? '');
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) return respond(401);
        if (playback && req.method === 'DELETE') return previews.revoke(res, route);
        if ((route === '/api/state' || route === '/api/activity') && req.method === 'GET') {
          const query = activityInput.safeParse({
            status: params.get('status') ?? undefined,
            offset: params.has('offset') ? Number(params.get('offset')) : undefined,
            history_offset: params.has('history_offset') ? Number(params.get('history_offset')) : undefined,
          });
          requireThat(query.success, '任务筛选参数无效。');
          if (route === '/api/activity') return respond(200, await activity(root, path, query.data));
          return respond(200, {
            ...(await state(root, path, params.get('paged') === '1' ? query.data : undefined)),
            auto_sync: auto.status,
          });
        }
        const historyId = /^\/api\/history\/([a-f0-9]{32})\/assets$/.exec(route)?.[1];
        if (req.method === 'GET' && historyId)
          return respond(200, {
            assets: await historyAssets(path, root, await loadConfig(path), historyId),
          });
        if (route === '/api/provenance' && req.method === 'POST') {
          const result = z
            .strictObject({ asset_id: inputs.media_get_asset.shape.asset_id })
            .safeParse(await consoleInput(req, 2048));
          requireThat(result.success, '素材 ID 无效。');
          return respond(
            200,
            await provenance(path, root, await loadConfig(path), result.data.asset_id, true),
          );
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
              asset_ids: z.array(inputs.media_get_asset.shape.asset_id).min(1).max(MAX_TAG_BATCH),
              tags: inputs.media_set_asset_tags.shape.tags,
            })
            .safeParse(await consoleInput(req, 64 * 1024));
          requireThat(parsed.success, '标签格式无效。');
          const stop = new AbortController();
          res.once('close', () => stop.abort());
          if (res.destroyed) return;
          const items = await gateway.tagAssets(parsed.data.asset_ids, parsed.data.tags, {
            config: path,
            roots,
            signal: stop.signal,
          });
          if (!res.destroyed) respond(200, { items });
          return;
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
        if (route === '/api/webdav/auto' && (req.method === 'GET' || req.method === 'POST')) {
          // 重新打开控制台时主动检查一次。其余页面轮询只读取内存中的进度。
          if (req.method === 'POST' && !saving) await auto.check();
          return respond(200, auto.status ?? null);
        }
        if (route === '/api/webdav/settings' && req.method === 'GET')
          return respond(200, await webdavForm(path));
        if (route === '/api/webdav/settings' && (req.method === 'PUT' || req.method === 'DELETE')) {
          if (saving) throw new Conflict();
          saving = true;
          try {
            const input = await consoleInput(req, 32 * 1024);
            const form = await withConfigLock(path, () =>
              updateWebdav(path, input, req.method === 'DELETE'),
            );
            void auto.reconfigure(form);
            return respond(200, form);
          } finally {
            saving = false;
          }
        }
        if (route === '/api/webdav/test' && req.method === 'POST')
          return respond(200, await testWebdav(path, await consoleInput(req, 32 * 1024)));
        if (route === '/api/webdav/unlock' && req.method === 'POST') {
          if (saving) throw new Conflict();
          saving = true;
          try {
            const { form, webdav } = await webdavUnlock(path, await consoleInput(req, 4096));
            auto.unlocked(form, webdav);
            return respond(200, {
              ...(await state(root, path, {})),
              webdav,
              auto_sync: auto.status,
              webdav_form: form,
            });
          } finally {
            saving = false;
          }
        }
        if (route === '/api/webdav' && req.method === 'GET') {
          const current = auto.status;
          const webdav = await webdavStatus(
            path,
            params.get('connection_revision') ?? undefined,
            undefined,
            params.get('review') === '1' ? 'review' : 'status',
          );
          if (
            webdav.unlock &&
            current === auto.status &&
            current?.connection_revision === webdav.unlock.connection_revision
          )
            auto.manual(webdav);
          return respond(200, webdav);
        }
        if (route === '/api/webdav' && req.method === 'POST') {
          if (saving) throw new Conflict();
          saving = true;
          try {
            const parsed = z
              .strictObject({
                action: z.enum(['push', 'pull', 'sync']),
                revision: z.string(),
                force: z.boolean().optional(),
                connection_revision: z.string().length(64).optional(),
                confirm_history: z.string().length(64).optional(),
                remote_revision: z.string().length(64).optional(),
              })
              .safeParse(await consoleInput(req, 2048));
            requireThat(parsed.success, 'WebDAV 请求格式无效。');
            if (parsed.data.action === 'sync') {
              const webdav = await syncNow(path, parsed.data.revision, parsed.data.connection_revision);
              auto.manual(webdav);
              return respond(200, { ...(await state(root, path, {})), webdav, auto_sync: auto.status });
            }
            if (parsed.data.action === 'push') {
              const webdav = await webdavPush(
                path,
                parsed.data.revision,
                !!parsed.data.force,
                parsed.data.connection_revision,
                undefined,
                parsed.data.remote_revision,
              );
              auto.manual(webdav);
              return respond(200, { ...(await state(root, path, {})), webdav, auto_sync: auto.status });
            }
            const webdav = await webdavPull(
              path,
              parsed.data.revision,
              parsed.data.confirm_history,
              parsed.data.connection_revision,
              undefined,
              parsed.data.remote_revision,
            );
            auto.manual(webdav);
            return respond(200, { ...(await state(root, path, {})), webdav, auto_sync: auto.status });
          } finally {
            saving = false;
          }
        }
        if (route === '/api/config/restore' && req.method === 'POST') {
          if (saving) throw new Conflict();
          saving = true;
          try {
            await restore(req, path);
            auto.saved();
            return respond(200, { ...(await state(root, path, {})), auto_sync: auto.status });
          } finally {
            saving = false;
          }
        }
        if (route === '/api/config' && (req.method === 'PUT' || req.method === 'DELETE')) {
          if (saving) throw new Conflict();
          saving = true;
          try {
            await update(req, path);
            auto.saved();
            return respond(200, { ...(await state(root, path, {})), auto_sync: auto.status });
          } finally {
            saving = false;
          }
        }
        if (route === '/api/files' && req.method === 'GET') {
          const kind = params.get('kind') || undefined;
          const sort = params.get('sort') || undefined;
          const count = (key: string) => {
            const raw = params.get(key);
            if (raw === null) return undefined;
            const value = Number(raw);
            requireThat(Number.isSafeInteger(value) && value >= 0, '素材筛选参数无效。');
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
            return respond(200, {
              items: [],
              total: 0,
              all_total: 0,
              next_offset: null,
              next_cursor: null,
              tags: [],
            });
          const stop = new AbortController();
          res.once('close', () => stop.abort());
          if (res.destroyed) return;
          const result = await gallery(root, await loadConfig(path), path, {
            index,
            signal: stop.signal,
            query: params.get('query') ?? undefined,
            kind: kind as Medium | undefined,
            tag: params.get('tag') || undefined,
            sort: sort as 'newest' | 'largest' | 'name' | undefined,
            offset: count('offset'),
            cursor: params.get('cursor') ?? undefined,
            limit: count('limit'),
          });
          if (!res.destroyed) respond(200, result);
          return;
        }
        const match = /^\/api\/preview\/(image|audio|video)\/([^/]+)$/.exec(route);
        if (
          match?.[2] &&
          mediaName(match[2], match[1] as Medium) &&
          (req.method === 'GET' || (req.method === 'POST' && match[1] !== 'image'))
        ) {
          await previews.preview(req, res, match[1] as Medium, match[2], params.get('view'));
          return;
        }
        respond(404);
      } catch (error) {
        if (res.destroyed) return;
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (error instanceof LockBusy)
          respond(409, {
            error: localize(
              `配置正在保存，或上次保存异常中断。若确认没有其他进程在写入，可删除 ${error.lockPath} 后重试。`,
              `Configuration is being saved, or the previous save was interrupted. If no other process is writing, delete ${error.lockPath} and retry.`,
            ),
          });
        else if (error instanceof HistoryConfirmation)
          respond(409, {
            error: error.message,
            code: 'history_confirmation',
            history_days: error.days,
            confirmation: error.confirmation,
            modified: error.modified,
          });
        else if (error instanceof BackupConflict)
          respond(409, { error: translate('备份已变化，请刷新后重试。') });
        else if (error instanceof Conflict)
          respond(409, { error: translate('配置已被其他进程修改，请刷新后重试。') });
        else if (error instanceof Problem && error.code === 'history_cleanup_failed')
          respond(500, { error: error.message, code: error.code });
        else if (
          error instanceof Problem &&
          (error.code === 'webdav_conflict' ||
            error.code === 'webdav_review_expired' ||
            error.code === 'webdav_locked' ||
            error.code === 'webdav_unverified' ||
            error.code === 'webdav_settings_changed' ||
            error.code === 'history_confirmation_expired')
        )
          respond(409, { error: error.message, code: error.code });
        else respond(400, { error: safeError(error) });
      }
    });
  };
}
