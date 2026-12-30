import type { Action } from '../src/core/capabilities.js';
import type { Op } from './profile.js';
import type { Model } from './ui.js';

export type Reference = { name: string; bytes: number; id: string } & (
  | { file: File }
  | { output: string; revision: string }
);

export interface Result {
  error_code?: string;
  status: string;
  task_id?: string;
  submitted: boolean;
  media: { path: string; bytes: number; width: number; height: number }[];
  errors: string[];
  warnings: string[];
  receipts: string[];
}

export interface Draft {
  request_id: string;
  args: Settings;
  revision: string;
  files: Reference[];
  endpoint: string;
  operation: Op;
}

export type Settings = {
  profile: string;
  model: string;
  prompt: string;
  capability: Action;
  n: number | undefined;
  voice: string | undefined;
  speed: number | undefined;
  duration: number | undefined;
  fps: number | undefined;
  size: string | undefined;
  params: Record<string, unknown>;
};

export const modelKey = (m: Model) => JSON.stringify([m.profile, m.model]);
export const filename = (path: string) => path.split(/[\\/]/).at(-1) ?? '';

// 从测试表单读取模型参数，供确认页与提交请求共用。
export function settings(form: HTMLFormElement, model: Model): Settings {
  const data = new FormData(form);
  const params = Object.fromEntries(
    Object.entries(model.params ?? {}).map(([key, spec]) => {
      const v = data.get(`param.${key}`);
      return [key, spec.type === 'number' ? Number(v) : spec.type === 'boolean' ? v === 'true' : v];
    }),
  );
  return {
    profile: model.profile,
    model: model.model,
    prompt: String(data.get('prompt') ?? '').trim(),
    capability: model.capability as Action,
    n: data.has('n') ? Number(data.get('n')) : undefined,
    voice: data.has('voice') ? String(data.get('voice')) : undefined,
    speed: data.has('speed') ? Number(data.get('speed')) : undefined,
    duration: data.has('duration') ? Number(data.get('duration')) : undefined,
    fps: data.get('fps') ? Number(data.get('fps')) : undefined,
    size: data.has('size') ? String(data.get('size')) : undefined,
    params,
  };
}
