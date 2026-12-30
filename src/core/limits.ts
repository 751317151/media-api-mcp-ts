// 共享常量放在不依赖 Node 内置模块的文件里，便于浏览器端安全引用。
export const MiB = 1024 * 1024;
export const IMAGE_LIMIT = 24 * MiB;
export const MAX_JSON = 96 * MiB;
export const VERSION = '0.2.0';
export const SERVICE = 'media-api-mcp-ts';
