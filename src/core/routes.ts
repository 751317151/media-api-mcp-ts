// Pure checks shared by the local form and the on-disk configuration schema.
export function validName(value: string) {
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(value) && value !== 'constructor' && value !== 'prototype';
}
export function validBase(value: string) {
  if (value.length > 2048) return false;
  if (
    !/^https?:\/\/[^/]/.test(value) ||
    /[\s\\?#@]/.test(value) ||
    /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return (
      !!url.hostname &&
      !url.password &&
      !url.username &&
      url.port !== '0' &&
      (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    );
  } catch {
    return false;
  }
}
const reserved = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'accept-encoding',
  'content-type',
  'accept',
  'upgrade',
  'trailer',
  'expect',
  'te',
]);
export function validHeader(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_-]{0,79}$/.test(value) && !reserved.has(value.toLowerCase());
}
export const envPattern = /^[a-zA-Z_][a-zA-Z_0-9]{0,95}$/;
export const pathModelPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
export function route(value: string, id = false) {
  if (id && value.split('{id}').length !== 2) return false;
  // The only permitted query is one named job ID, never a full request URL.
  const path = id
    ? value.replace(/\?[A-Za-z][A-Za-z0-9_-]{0,47}=\{id\}$/, '').replace('{id}', 'job')
    : value.replace('{voice}', 'voice').replace('{model}', 'model');
  return (
    /^\/?[a-zA-Z0-9_.~/-][a-zA-Z0-9_.~:/-]*$/.test(path) &&
    !path.startsWith('//') &&
    !/^[^/]+:/.test(path) &&
    !path.split('/').some((s) => s === '.' || s === '..')
  );
}
