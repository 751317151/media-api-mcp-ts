import type { Config } from '../core/config.js';
import { locateAsset } from '../media/catalog.js';
import { forgetProtected, protect, unprotect } from './protection.js';
import { hash, readStore, type TaskStore } from './store.js';

// 提示词单独保护，只在本机控制台核验过项目、历史期限和文件版本后读取。
const promptKey = (root: string, run: string) => hash(`image-prompt:${hash(root)}:${run}`).slice(0, 32);

export async function saveImagePrompt(store: TaskStore, root: string, run: string, prompt: string) {
  const blob = await protect(promptKey(root, run), prompt);
  let saved = false;
  try {
    // 保护文本期间可能已关闭历史、清理记录或收到同一任务的另一份结果。
    saved = !!store.db
      .prepare(`INSERT OR IGNORE INTO image_prompts(run,protected)
      SELECT id,? FROM history WHERE id=? AND scope=? AND action IN ('image','image_to_image','edit')`)
      .run(blob, run, hash(root)).changes;
  } finally {
    if (!saved) await forgetProtected(blob);
  }
}

async function imagePrompt(config: string, root: string, run: string) {
  const blob = readStore(config, (store) => {
    if (!store?.hasTable('image_prompts')) return;
    return store.db.prepare('SELECT protected FROM image_prompts WHERE run=?').get(run)?.protected;
  });
  if (blob instanceof Uint8Array) return unprotect(promptKey(root, run), blob);
}

async function verified(root: string, cfg: Config, asset: unknown, version: unknown) {
  try {
    const item = await locateAsset(root, cfg, String(asset));
    if (item.version === version) return { asset_id: item.asset_id, relative_path: item.relative_path };
  } catch {
    /* A moved or unavailable asset must not invalidate the rest of the history. */
  }
}

export async function provenance(
  config: string,
  root: string,
  cfg: Config,
  asset: string,
  includePrompt = false,
) {
  const unknown = { status: 'unknown' as const };
  if (!cfg.history_days) return unknown;
  const data = readStore(config, (store) => {
    if (!store?.hasTable('file_versions')) return;
    const row = store.db
      .prepare(`SELECT h.id AS history_id,h.profile,h.action AS capability,h.created,m.model,v.version
     FROM request_files f JOIN file_versions v USING(run,position)
     JOIN history h ON h.id=f.run JOIN history_meta m ON m.id=h.id
     WHERE f.asset=? AND h.scope=? AND h.created>? ORDER BY h.created DESC LIMIT 1`)
      .get(asset, hash(root), Date.now() - cfg.history_days * 86400000);
    if (!row) return;
    const inputs = store.db
      .prepare('SELECT position,asset,version FROM history_inputs WHERE run=? ORDER BY position')
      .all(String(row.history_id));
    return { row, inputs };
  });
  if (!data || !(await verified(root, cfg, asset, data.row.version))) return unknown;
  const { version: _, ...details } = data.row;
  const inputs = await Promise.all(
    data.inputs.map(async (input) => {
      if (input.asset == null) return { position: input.position, type: 'external' };
      const ref = await verified(root, cfg, input.asset, input.version);
      return ref
        ? { position: input.position, type: 'asset', ...ref }
        : { position: input.position, type: 'unavailable' };
    }),
  );
  const prompt =
    includePrompt && asset.startsWith('asset:image:')
      ? await imagePrompt(config, root, String(details.history_id)).catch(() => undefined)
      : undefined;
  return { status: 'known', ...details, inputs, ...(prompt && { prompt }) };
}

function outputs(store: TaskStore, ids: string[]) {
  if (!ids.length || !store.hasTable('file_versions')) return [];
  return store.db
    .prepare(`SELECT run,asset,version FROM request_files JOIN file_versions USING(run,position)
    WHERE run IN (${ids.map(() => '?').join(',')}) ORDER BY run,position`)
    .all(...ids);
}

// 控制台只在展开记录时检查对应结果，版本已变化或不属于此项目的文件不返回。
export async function historyAssets(config: string, root: string, cfg: Config, id: string) {
  if (!cfg.history_days) return [];
  const files = readStore(config, (store) => {
    if (!store?.hasTable('file_versions')) return [];
    return store.db
      .prepare(`SELECT f.run,f.asset,v.version FROM request_files f
      JOIN file_versions v USING(run,position) JOIN history h ON h.id=f.run
      WHERE h.scope=? AND h.id=? AND h.created>? ORDER BY f.position`)
      .all(hash(root), id, Date.now() - cfg.history_days * 86400000);
  });
  return (await verifiedOutputs(root, cfg, files)).get(id) ?? [];
}

export async function historyWithAssets(config: string, root: string, cfg: Config, limit = 20) {
  const empty = { items: [], total: 0, priced: 0, estimated_usd: 0 };
  if (!cfg.history_days) return empty;
  const snapshot = readStore(config, (store) => {
    if (!store) return;
    const history = store.history(root, limit, cfg.history_days);
    const files = outputs(
      store,
      history.items.map((row) => String(row.id)),
    );
    return { history, files };
  });
  if (!snapshot) return empty;
  const groups = await verifiedOutputs(root, cfg, snapshot.files);
  return {
    ...snapshot.history,
    items: snapshot.history.items.map((row) => ({ ...row, assets: groups.get(String(row.id)) ?? [] })),
  };
}

async function verifiedOutputs(root: string, cfg: Config, files: ReturnType<typeof outputs>) {
  const groups = new Map<string, { asset_id: string; relative_path: string }[]>();
  // Bound concurrent filesystem checks, including for a full page of multi-output jobs.
  for (let i = 0; i < files.length; i += 8) {
    const batch = files.slice(i, i + 8);
    const refs = await Promise.all(batch.map((f) => verified(root, cfg, f.asset, f.version)));
    batch.forEach((file, index) => {
      const ref = refs[index];
      if (!ref) return;
      const key = String(file.run);
      const items = groups.get(key) ?? [];
      items.push(ref);
      groups.set(key, items);
    });
  }
  return groups;
}
