import { z } from 'zod';
import { type Config, connectionFields } from '../core/config.js';
import { authHeaders } from '../core/credentials.js';
import { fail, MiB, Problem, requireThat } from '../core/errors.js';
import { localize } from '../core/locale.js';
import { validName } from '../core/routes.js';

// A connection can be checked before a model or any generation routes exist.
export const modelLookup = z.strictObject({
  revision: z.string().length(64),
  name: z.string().refine(validName),
  ...connectionFields,
  secret: z
    .string()
    .regex(/^[!-~]{1,4096}$/)
    .optional(),
});
type Lookup = z.infer<typeof modelLookup>;
const maxBytes = 4 * MiB;
const maxModels = 2000;
const trimBase = (value: string) => value.replace(/\/+$/, '');

async function lookupHeaders(input: Lookup, config?: Config) {
  const { name, auth, secret, headers, base_url } = input;
  if (auth.type === 'none') {
    requireThat(!secret, '无需认证的接口不能附带密钥。');
    return headers;
  }
  requireThat(!secret || !auth.key_env, '请只选择一种凭据来源。');
  requireThat(
    auth.type !== 'header' ||
      !Object.keys(headers).some((k) => k.toLowerCase() === auth.header.toLowerCase()),
    '认证请求头与其他请求头冲突。',
  );
  if (!secret) {
    // Never use the console as a way to route arbitrary environment or vault keys to a draft URL.
    const saved = config && Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
    requireThat(
      saved &&
        trimBase(saved.base_url) === trimBase(base_url) &&
        saved.auth.type === auth.type &&
        (saved.auth.key_env ?? null) === (auth.key_env ?? null) &&
        (auth.type !== 'header' || saved.auth.header.toLowerCase() === auth.header.toLowerCase()),
      auth.key_env
        ? '使用新的环境变量或地址时，请先保存接口，再获取模型。'
        : '请填写 API Key 后再获取模型。',
    );
  }
  const credentials = await authHeaders(name, input, secret).catch(() =>
    fail(
      auth.key_env
        ? '无法读取密钥，请检查环境变量并重启控制台。'
        : '未找到可用密钥，请填写 API Key 后重试。',
    ),
  );
  return { ...headers, ...credentials };
}

function httpError(status: number) {
  const prefix = localize(`获取模型失败（HTTP ${status}）。`, `Model lookup failed (HTTP ${status}).`);
  if (status === 401 || status === 403)
    return (
      prefix +
      localize(
        '请检查密钥、认证方式和模型列表权限。',
        ' Check the key, authentication method and model-list permissions.',
      )
    );
  if (status === 404 || status === 405)
    return (
      prefix +
      localize(
        '请核对基础地址及版本前缀。若接口不支持 GET /models，可手动填写模型 ID。',
        ' Check the base URL and version prefix. If the endpoint does not support GET /models, enter the model ID manually.',
      )
    );
  if (status >= 300 && status < 400)
    return (
      prefix +
      localize(
        '请直接填写最终的 API 基础地址，不支持重定向。',
        ' Enter the final API base URL directly; redirects are not supported.',
      )
    );
  if (status === 429)
    return prefix + localize('请求过于频繁，请稍后再试。', ' Too many requests. Try again later.');
  return (
    prefix + localize('请检查服务商状态或稍后重试。', ' Check the provider status or try again later.')
  );
}

async function readPage(response: Response, budget: { remaining: number }) {
  try {
    requireThat(response.ok, httpError(response.status));
    const limitError = '模型列表过大，请手动填写模型 ID。';
    requireThat(Number(response.headers.get('content-length') ?? 0) <= budget.remaining, limitError);
    const chunks: Uint8Array[] = [];
    if (response.body)
      for await (const chunk of response.body) {
        budget.remaining -= chunk.length;
        requireThat(budget.remaining >= 0, limitError);
        chunks.push(chunk);
      }
    try {
      return JSON.parse(
        Buffer.concat(chunks)
          .toString('utf8')
          .replace(/^\uFEFF/, ''),
      ) as unknown;
    } catch {
      fail('接口没有返回 JSON 模型列表，请检查 API 基础地址或手动填写模型 ID。');
    }
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function modelId(row: unknown) {
  const item = object(row);
  const id =
    typeof row === 'string'
      ? row
      : (item.id ??
        item.model_id ??
        (typeof item.name === 'string' ? item.name.replace(/^models\//, '') : ''));
  if (typeof id !== 'string' || id.length > 256 || /[\p{Cc}\p{Cf}]/u.test(id)) return '';
  return id.trim();
}

/** Reads metadata only. Never follow provider-supplied URLs or forward their response bodies. */
export async function providerModels(input: Lookup, config: Config | undefined, cancelled: AbortSignal) {
  const headers = await lookupHeaders(input, config);
  const url = new URL(`${trimBase(input.base_url)}/models`);
  const timeout = AbortSignal.timeout(20000);
  const signal = AbortSignal.any([cancelled, timeout]);
  const ids = new Set<string>();
  const tokens = new Set<string>();
  const budget = { remaining: maxBytes };
  const key =
    input.auth.type === 'none'
      ? ''
      : input.auth.type === 'bearer'
        ? headers.Authorization?.slice(7)
        : headers[input.auth.header];
  try {
    for (;;) {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        redirect: 'manual',
        signal,
      });
      const payload = await readPage(response, budget);
      const meta = object(payload);
      const list = Array.isArray(payload) ? payload : (meta.data ?? meta.models);
      requireThat(Array.isArray(list), '未识别模型列表，请核对 API 基础地址或手动填写模型 ID。');
      for (const row of list) {
        const id = modelId(row);
        if (!id || (key && (id === key || (key.length >= 6 && id.includes(key))))) continue;
        ids.add(id);
        if (ids.size > maxModels) return { models: [...ids].slice(0, maxModels), partial: true };
      }
      const next = meta.nextPageToken;
      if (!next) return { models: [...ids], partial: meta.has_more === true };
      if (typeof next !== 'string' || next.length > 2048 || tokens.has(next) || tokens.size >= 4)
        return { models: [...ids], partial: true };
      tokens.add(next);
      url.searchParams.set('pageToken', next);
    }
  } catch (error) {
    if (error instanceof Problem) throw error;
    if (timeout.aborted) fail('获取模型超时，请稍后再试或手动填写模型 ID。');
    fail('无法连接模型接口，请检查 API 基础地址和网络。');
  }
}
