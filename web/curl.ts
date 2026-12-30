import { type Action, acceptsImages, medium, validSize } from '../src/core/capabilities.js';
import { route, validBase } from '../src/core/routes.js';
import { tr } from './i18n.js';
import {
  type Auth,
  actions,
  type Draft,
  labels,
  type Op,
  type Profile,
  routePreview,
  routes,
  updateOperation,
} from './profile.js';

// This is a deliberately small text grammar. Never execute cURL, expand variables or open @files.
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const syntax = () => tr('仅支持一条 cURL 命令。请检查引号、续行符和参数，移除管道及命令替换。');
function tokenize(source: string) {
  check(
    source.length <= 32768 && new TextEncoder().encode(source).length <= 32768 && !source.includes('\0'),
    tr('请粘贴不超过 32 KiB 的文本示例。'),
  );
  const text = source.trim().replaceAll('\r\n', '\n');
  const parts: string[] = [];
  let word = '',
    quote = '',
    started = false;
  function flush() {
    if (started) parts.push(word);
    started = false;
    word = '';
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote === "'") {
      if (c === quote) quote = '';
      else word += c;
      continue;
    }
    if (c === '\\') {
      const next = text.charAt(++i);
      check(next, syntax());
      if (next === '\n') continue;
      word += quote && !'"\\$`'.includes(next) ? `\\${next}` : next;
      started = true;
      continue;
    }
    check(c !== '`' && !(c === '$' && text[i + 1] === '('), syntax());
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
      continue;
    }
    check(!/[\r\n;|&<>]/.test(c), syntax());
    if (/\s/.test(c)) {
      flush();
      continue;
    }
    started = true;
    if (c === "'" || c === '"') quote = c;
    else word += c;
  }
  check(!quote, syntax());
  flush();
  check(/^curl(?:\.exe)?$/i.test(parts.shift() ?? ''), tr('请从 curl 开始粘贴一条完整的 POST 请求。'));
  return parts;
}

const flags: Record<string, string> = {
  '-X': 'method',
  '--request': 'method',
  '-H': 'header',
  '--header': 'header',
  '--url': 'url',
  '-d': 'json',
  '--data': 'json',
  '--data-raw': 'json',
  '--data-binary': 'json',
  '--json': 'json',
  '-F': 'form',
  '--form': 'form',
};
function readCommand(source: string) {
  const tokens = tokenize(source);
  let url = '',
    method = '',
    contentType = '',
    json: string | undefined;
  let auth: Auth | undefined;
  const form: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? '';
    if (['-s', '-S', '-sS', '--silent', '--show-error'].includes(token)) continue;
    const option = token.startsWith('--') ? (token.split('=', 1)[0] ?? '') : token.slice(0, 2);
    const flag = Object.hasOwn(flags, option) ? flags[option] : undefined;
    if (!flag) {
      check(
        !url && /^https?:\/\//.test(token),
        tr('仅支持单个地址、请求头、POST、JSON 或 -F 表单字段。请移除其他 cURL 选项。'),
      );
      url = token;
      continue;
    }
    const value =
      token === option ? tokens[++i] : token.slice(option.length + (option.startsWith('--') ? 1 : 0));
    check(
      value && !value.startsWith('@'),
      tr('缺少参数或引用了外部文件。只允许在图片字段中使用 @文件名。'),
    );
    if (flag === 'url') {
      check(!url, tr('只能提供一个请求地址。'));
      url = value;
    } else if (flag === 'method') {
      check(!method && value.toUpperCase() === 'POST', tr('仅支持单个 POST 请求。'));
      method = value;
    } else if (flag === 'header') {
      const pair = /^([A-Za-z0-9_-]+):[ \t]*(.+)$/.exec(value);
      const key = pair?.[1] ?? '';
      const header = pair?.[2]?.trim() ?? '';
      check(key && header, tr('请求头格式无效，请检查 -H 参数。'));
      if (/^content-type$/i.test(key)) {
        check(!contentType, tr('请移除重复的 Content-Type。'));
        contentType = header.toLowerCase();
      } else if (/^accept$/i.test(key)) {
        check(/^(?:application\/json|\*\/\*)$/i.test(header), tr('仅支持默认的 JSON 响应协商。'));
      } else {
        check(!auth, tr('请仅保留一种认证方式。'));
        if (/^authorization$/i.test(key)) {
          check(/^bearer\s+\S+$/i.test(header), tr('Authorization 仅支持 Bearer 认证。'));
          auth = { type: 'bearer' };
        } else {
          check(
            /^(?:x-api-key|api-key|x-goog-api-key|xi-api-key|x-auth-token)$/i.test(key),
            tr('此请求头暂不支持自动导入，请手动配置。'),
          );
          auth = { type: 'header', header: key };
        }
      }
    } else if (flag === 'json') {
      check(json === undefined && !form.length, tr('JSON 和表单不能混用，且只支持一个 JSON 请求体。'));
      json = value;
    } else {
      check(json === undefined, tr('JSON 和表单不能混用。'));
      form.push(value);
    }
  }
  check(
    url && validBase(url) && !url.includes('%') && !/[{}$]/.test(url) && !/\bsk-/i.test(url),
    tr('请使用不含凭据、变量、查询参数或片段的 HTTPS 地址。本机回环地址允许 HTTP。'),
  );
  check(
    !contentType ||
      (form.length
        ? contentType === 'multipart/form-data'
        : /^application\/json(?:\s*;\s*charset=utf-8)?$/.test(contentType)),
    tr('Content-Type 与请求体不匹配。multipart 的 boundary 会自动生成。'),
  );
  return { url, auth: auth ?? { type: 'none' as const }, form, json };
}

function bodyFields(json: string | undefined, form: string[]) {
  const fields = new Map<string, unknown>();
  let imageField: string | undefined;
  let count = 0;
  if (json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw Error(tr('无法解析 JSON，请检查请求体的引号和逗号。'));
    }
    check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), tr('JSON 请求体须为对象。'));
    for (const [key, value] of Object.entries(parsed)) fields.set(key, value);
  }
  for (const item of form) {
    const index = item.indexOf('=');
    const key = item.slice(0, index),
      value = item.slice(index + 1);
    check(index > 0 && value && !fields.has(key), tr('表单字段为空或重复。'));
    if (key === 'image' || key === 'image[]') {
      check(
        /^@[^,;\r\n]+$/.test(value) &&
          value !== '@-' &&
          (!imageField || imageField === key) &&
          ++count <= 4,
        tr('使用 image=@文件名 或 image[]=@文件名。同一请求请统一字段名，最多四张。'),
      );
      imageField = key;
    } else {
      check(!/^[@<]/.test(value), tr('仅图片字段可使用文件引用。'));
      fields.set(key, value);
    }
  }
  return { fields, imageField, count };
}

function splitEndpoint(raw: string) {
  const url = new URL(raw);
  const rest = url.pathname.slice(1);
  check(
    rest && !rest.endsWith('/') && !rest.includes('//') && route(rest),
    tr('请提供带有完整请求路径的接口地址。'),
  );
  const match = actions.find((a) => rest === routes[a][2] || rest.endsWith(`/${routes[a][2]}`));
  const path = match ? routes[match][2] : rest.slice(rest.lastIndexOf('/') + 1);
  const base_url = url.origin + url.pathname.slice(0, -path.length - 1);
  check(path.length <= 512 && route(path) && validBase(base_url), tr('无法拆分基础地址与请求路径。'));
  return { match, path, base_url, url: url.href };
}

export function parseCurl(source: string, selected?: Action) {
  const command = readCommand(source);
  const { match, path, base_url, url } = splitEndpoint(command.url);
  const { fields, imageField, count } = bodyFields(command.json, command.form);
  const inferred = match === 'image_to_image' ? 'edit' : match;
  const action =
    selected ??
    (count && inferred === 'image'
      ? 'image_to_image'
      : count && inferred === 'video'
        ? 'image_video'
        : inferred);
  check(action, tr('无法判断媒体能力，请先选择导入能力，再粘贴示例。'));
  check(
    acceptsImages(action) === Boolean(count) && (action !== 'image_video' || count === 1),
    tr('图片数量与所选能力不符。参考图需用 -F 上传，图生视频只接受一张。'),
  );
  const kind = medium(action);
  const model = fields.get('model');
  check(
    typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(model) && !/^sk-/i.test(model),
    tr('请在请求体中提供明确的 model ID，不能使用密钥或变量。'),
  );
  const prompt = action === 'speech' ? (fields.has('input') ? 'input' : 'text') : 'prompt';
  const example = fields.get(prompt);
  check(typeof example === 'string' && example.trim(), tr('请提供 prompt，语音合成请提供 input 或 text。'));
  const body: Record<string, string> = {
    model: '{{model}}',
    [prompt]: action === 'speech' ? '{{text}}' : '{{prompt}}',
  };
  const profile: Profile = { base_url, auth: command.auth, model };
  const op: Op = { path, transport: command.form.length ? 'multipart' : 'json' };
  if (imageField) Object.assign(op, { image_field: imageField, max_input_images: count });
  const number = (name: string, max: number, integer = false) => {
    const v = fields.get(name);
    check(
      typeof v === 'number' || (command.form.length && typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v)),
      tr('数值参数格式无效。'),
    );
    const n = Number(v);
    check(
      n > 0 && n <= max && (!integer || Number.isInteger(n)),
      tr('参数超出支持范围，请检查数量、时长、帧率或语速。'),
    );
    body[name] = `{{${name}}}`;
    return n;
  };
  const size = fields.get('size');
  if (fields.has('size') && kind !== 'audio') {
    check(typeof size === 'string' && validSize(size), tr('尺寸请使用 1024x1024 这样的宽高格式。'));
    body.size = '{{size}}';
  }
  if (kind === 'image') {
    const format = fields.get('response_format');
    check(
      format === undefined || format === 'url' || format === 'b64_json',
      tr('response_format 仅支持 url 或 b64_json。'),
    );
    profile.images = {
      response_format: format ?? 'omit',
      max_count: fields.has('n') ? number('n', 4, true) : 1,
    };
    if (typeof size === 'string') profile.images.size = size;
    if (format) body.response_format = '{{response_format}}';
  } else if (kind === 'video') {
    profile.videos = {};
    if (typeof size === 'string') profile.videos.size = size;
    if (fields.has('duration')) profile.videos.duration = number('duration', 3600);
    if (fields.has('fps')) profile.videos.fps = number('fps', 120, true);
  } else {
    profile.audio = {};
    if (action === 'speech') {
      if (fields.has('voice')) {
        const voice = fields.get('voice');
        check(
          typeof voice === 'string' && /^[\w.-]{1,128}$/.test(voice) && !/^sk-/i.test(voice),
          tr('音色 ID 无效。'),
        );
        profile.audio.voice = voice;
        body.voice = '{{voice}}';
      }
      if (fields.has('speed')) {
        profile.audio.speed = number('speed', 4);
        check(profile.audio.speed >= 0.25, tr('语速应在 0.25 到 4 之间。'));
      }
    } else if (fields.has('duration')) profile.audio.duration = number('duration', 3600);
  }
  check(
    [...fields.keys()].every((key) => Object.hasOwn(body, key)),
    tr('请求体含不支持的字段，请移除额外参数或使用高级 JSON。'),
  );
  // Preserve the field set from the example. Standard image requests use editable defaults.
  if (!(kind === 'image' && body.size && body.n)) op.body = body;
  const next = updateOperation(profile, action, op);
  check(routePreview(next, action) === url, tr('地址会被表单重写，请手动核对基础地址与路径。'));
  return { profile: next, action, op, url, label: labels[action] };
}

export type ImportedRequest = ReturnType<typeof parseCurl>;
export function importedDraft(parsed: ImportedRequest, name: string, includeReference: boolean): Draft {
  let profile = parsed.profile;
  const active = [parsed.action];
  if (includeReference && parsed.action === 'image' && parsed.op.transport === 'json') {
    profile = updateOperation(profile, 'image_to_image', {
      ...parsed.op,
      transport: 'multipart',
      image_field: 'auto',
      max_input_images: 1,
    });
    active.push('image_to_image');
  }
  return { template: 'custom', name, active, profile };
}
