// 共享常量放在不依赖 Node 内置模块的文件里，便于浏览器端安全引用。
export const MiB = 1024 * 1024;
export const IMAGE_LIMIT = 24 * MiB;
export const MAX_JSON = 96 * MiB;
// 默认一页必须可以在一个事务内批量修改。
export const GALLERY_PAGE_SIZE = 120;
export const MAX_TAG_BATCH = GALLERY_PAGE_SIZE;
export const ACTIVITY_PAGE_SIZE = 10;
export const DEFAULT_HISTORY_DAYS = 30;
export const MAX_HISTORY_DAYS = 365;
export const VERSION = '0.2.0';
export const SERVICE = 'media-api-mcp-ts';
