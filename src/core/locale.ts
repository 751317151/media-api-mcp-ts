import { AsyncLocalStorage } from 'node:async_hooks';

export type Locale = 'zh' | 'en';
// 控制台 HTTP 请求可携带 X-Media-Locale；未提供时沿用中文，MCP 与 CLI 行为不变。
const context = new AsyncLocalStorage<Locale>();

// 服务端中文提示的英文文案，按中文原文索引，由 fail/requireThat 统一翻译。
const en: Record<string, string> = {
  '打开控制台前请检查本地配置 JSON。': 'Check local config JSON before opening the console.',
  '请求须为 JSON。': 'Expected JSON.',
  '配置超过 4 MiB。': 'Configuration exceeds 4 MiB.',
  '已有的 .bak 文件不是媒体配置，请先移走再保存。':
    'Existing .bak file is not a media configuration. Move it before saving.',
  '请提供 --root 和有效端口。': 'Provide --root and a valid port.',
  '预览不可用，请在项目中打开原文件。': 'Preview unavailable. Open the file in your project.',
  '本地控制台启动失败。': 'Failed to start local console.',
  '请通过测试表单上传参考图。': 'Upload reference images through the test form.',
  '参考图合计不能超过 24 MiB。': 'Reference images must total 24 MiB or less.',
  '无法读取图片表单，请重新选择参考图。':
    'Could not read the image form. Select the reference images again.',
  '测试请求格式无效。': 'Invalid test request format.',
  '测试请求参数无效。': 'Invalid test request parameters.',
  '请确认测试，并检查模型、输入和测试参数。':
    'Confirm the test and check the model, inputs and test parameters.',
  '请使用测试接口。': 'Use the test page instead.',
  '测试参数与所选能力不匹配。': 'Test parameters do not match the selected capability.',
  '模型设置已变化，请刷新后重新选择。': 'Model settings changed. Refresh and select again.',
  '当前能力不接收图片。': 'This capability does not accept images.',
  '当前接口需要 1 张参考图。': 'This profile requires exactly 1 reference image.',
  '请选择当前项目中的图片素材。': 'Select an image asset from the current project.',
  '项目中的参考图已变化，请移除后重新选择。':
    'A project reference image changed. Remove it and select again.',
  '请选择非空图片，合计不能超过 24 MiB。': 'Select non-empty images totaling no more than 24 MiB.',
  '请求内容过大。': 'Request body is too large.',
  '请求内容不是有效的 JSON。': 'Request body is not valid JSON.',
  '配置请求格式无效。': 'Invalid configuration request.',
  '仅允许移除当前最后一个接口。': 'Only the last remaining profile can be removed.',
  '未找到要移除的接口。': 'The profile to remove was not found.',
  '找不到密钥对应的接口。': 'No profile matches this credential.',
  '素材 ID 无效。': 'Invalid asset ID.',
  '请核对接口和模型。': 'Check the profile and model.',
  '请求 ID 无效。': 'Invalid request ID.',
  '任务 ID 无效。': 'Invalid task ID.',
  '任务筛选参数无效。': 'Invalid task filter parameters.',
  '取消任务失败。': 'Could not cancel the task.',
  '标签格式无效。': 'Invalid tags.',
  '保存标签失败。': 'Could not save tags.',
  '素材筛选参数无效。': 'Invalid asset filter parameters.',
  '请设置 MEDIA_API_WEBDAV_URL 为 HTTPS 地址（本机回环地址可用 HTTP）。':
    'Set MEDIA_API_WEBDAV_URL to an HTTPS URL (HTTP is allowed for loopback hosts).',
  '请检查 WebDAV 自动同步开关和检查间隔。': 'Check the WebDAV automatic sync options and interval.',
  'WebDAV 地址不能包含用户名、密码、查询参数或片段；远程地址须使用 HTTPS。':
    'The WebDAV URL must not contain credentials, query parameters or fragments; remote hosts require HTTPS.',
  '远端配置已加密，请在控制台解锁后再同步。':
    'Unlock the encrypted remote file in the console before syncing.',
  '环境变量连接仅支持临时解锁。': 'Environment connections can only be unlocked for this session.',
  '远端缺少强 ETag，无法安全覆盖。请使用新的远端文件路径。':
    'The server did not provide a strong ETag. Choose a new file path to avoid overwriting another version.',
  '远端文件已变化，请刷新 WebDAV 状态后重新解锁。':
    'The remote file changed. Refresh WebDAV status and unlock it again.',
  '本机已有不同的 API 密钥，请核对后手动拉取。':
    'A different API key already exists locally. Review it before pulling manually.',
  '同步密码至少需要 4 个字符。': 'Use at least 4 characters for the sync passphrase.',
  '远端备份已变化，请重新核对备份时间后再试。':
    'The remote backup has changed. Review its timestamp again before retrying.',
  '首次启用或更改连接时，请输入独立的同步密码。':
    'Enter a separate sync passphrase when enabling encryption or changing connections.',
  '同步密码不能与 WebDAV 密码相同。': 'Choose a sync passphrase different from your WebDAV password.',
  '请先开启加密同步。': 'Enable encrypted sync first.',
  '加密同步文件超过 8 MiB。': 'The encrypted sync file exceeds 8 MiB.',
  '无法读取同步密码，请重新输入并保存。': 'Cannot access the sync passphrase. Enter it again and save.',
  '连接已更新，但未能清除系统凭据库中的旧同步密码。':
    'The connection was updated but the old sync passphrase could not be removed from the system credential store.',
  '配置或 API 密钥超过加密同步大小限制。':
    'The configuration or API keys exceed the encrypted sync size limit.',
  '无法读取本机 API 密钥，已暂停加密同步。':
    'Encrypted sync paused because local API keys could not be read.',
  '无法解密 WebDAV 文件，请检查同步密码、加密设置和远端文件。':
    'Cannot decrypt the WebDAV file. Check the sync passphrase, encryption settings and remote file.',
  'WebDAV 路径无效。': 'Invalid WebDAV path.',
  '请同时设置 MEDIA_API_WEBDAV_USER 和 MEDIA_API_WEBDAV_PASSWORD。':
    'Set MEDIA_API_WEBDAV_USER and MEDIA_API_WEBDAV_PASSWORD together.',
  '无法连接 WebDAV 服务。': 'Could not connect to the WebDAV service.',
  'WebDAV 请求被重定向，已拒绝。': 'The WebDAV request was redirected and rejected.',
  'WebDAV 认证失败，请检查用户名和密码。': 'WebDAV authentication failed. Check the username and password.',
  'WebDAV 上的配置已被其他设备修改，请先拉取核对。':
    'The configuration on WebDAV was changed by another device. Pull and review it first.',
  'WebDAV 上还没有配置文件。': 'No configuration file exists on WebDAV yet.',
  '无法核实 WebDAV 上已有的配置版本，请先拉取核对或确认强制上传。':
    'The existing WebDAV version cannot be verified. Pull and review it or explicitly confirm a forced upload.',
  '未配置 WebDAV。请在系统设置中保存连接，或设置 MEDIA_API_WEBDAV_URL。':
    'WebDAV is not configured. Save a connection in System settings or set MEDIA_API_WEBDAV_URL.',
  '无法使用系统凭据库。请检查系统权限或使用 WebDAV 环境变量。':
    'Cannot access the system credential store. Check permissions or use WebDAV environment variables.',
  '未找到 WebDAV 密码，请重新输入并保存。': 'WebDAV password not found. Enter and save it again.',
  '无法读取本机 WebDAV 设置，请检查配置目录中的 .webdav-settings.json 文件。':
    'Cannot read local WebDAV settings. Check the .webdav-settings.json file in the configuration directory.',
  'WebDAV 连接设置已变化，请重新载入后再试。':
    'WebDAV connection settings changed. Reload the connection and try again.',
  '请检查 WebDAV 地址、文件路径、用户名和密码。': 'Check the WebDAV URL, file path, username and password.',
  '首次设置或更改地址、文件路径、用户名时，请输入 WebDAV 密码。':
    'Enter the WebDAV password for a new connection or after changing the URL, file path or username.',
  '填写 WebDAV 密码时也需要用户名。': 'A WebDAV password requires a username.',
  '连接已更新，但未能清除系统凭据库中的旧 WebDAV 密码。':
    'The connection was updated, but the old WebDAV password could not be removed from the system credential store.',
  '没有可上传的本地配置。': 'No local configuration to upload.',
  '本地配置不是有效的媒体配置。': 'The local configuration is not a valid media configuration.',
  'WebDAV 上的配置不是有效的媒体配置。': 'The configuration on WebDAV is not a valid media configuration.',
  'WebDAV 请求格式无效。': 'Invalid WebDAV request.',
  '恢复请求格式无效。': 'Invalid restore request.',
  '备份已变化，请刷新后重试。': 'The backup changed. Refresh and try again.',
  '请先确认提交历史保留策略的变化。': 'Confirm the change to submission history retention first.',
  '配置已变化，请刷新后重新拉取并核对历史保留策略。':
    'The configuration changed. Refresh and pull again to review the history retention policy.',
  '配置已保存，但历史清理未完成。请检查本地数据库并刷新控制台。':
    'Configuration saved, but history cleanup did not finish. Check the local database and refresh the console.',
  '备份文件不存在或不是有效的媒体配置。':
    'The backup file is missing or is not a valid media configuration.',
  '已有测试请求正在处理，请等本次任务完成。':
    'Another test request is still running. Wait for it to finish.',
  '请检查接口名称、API 基础地址和认证设置。':
    'Check the profile name, API base URL and authentication settings.',
  '图片超过 24 MiB，无法预览。': 'The image exceeds 24 MiB and cannot be previewed.',
  '配置已被其他进程修改，请刷新后重试。':
    'Configuration was changed by another process. Refresh and try again.',
  '此接口未使用系统凭据库。': 'This profile does not use the system credential store.',
  '系统凭据库不可用，配置未保存。请检查系统权限或改用环境变量。':
    'The system credential store is unavailable, so the configuration was not saved. Check system permissions or use an environment variable.',
  '配置未保存，无法确认密钥是否已还原。请检查系统凭据库。':
    'Configuration was not saved, and the credential could not be verified as restored. Check the system credential store.',
  '无需认证的接口不能附带密钥。': 'Profiles without authentication cannot include a key.',
  '请只选择一种凭据来源。': 'Choose only one credential source.',
  '认证请求头与其他请求头冲突。': 'The authentication header conflicts with another request header.',
  '使用新的环境变量或地址时，请先保存接口，再获取模型。':
    'Save the profile before fetching models when using a new environment variable or address.',
  '请填写 API Key 后再获取模型。': 'Enter an API key before fetching models.',
  '无法读取密钥，请检查环境变量并重启控制台。':
    'Could not read the credential. Check the environment variable and restart the console.',
  '未找到可用密钥，请填写 API Key 后重试。':
    'No usable credential was found. Enter an API key and try again.',
  '模型列表过大，请手动填写模型 ID。': 'The model list is too large. Enter the model ID manually.',
  '接口没有返回 JSON 模型列表，请检查 API 基础地址或手动填写模型 ID。':
    'The endpoint did not return a JSON model list. Check the API base URL or enter the model ID manually.',
  '未识别模型列表，请核对 API 基础地址或手动填写模型 ID。':
    'Unrecognized model list. Check the API base URL or enter the model ID manually.',
  '获取模型超时，请稍后再试或手动填写模型 ID。':
    'Fetching models timed out. Try again later or enter the model ID manually.',
  '无法连接模型接口，请检查 API 基础地址和网络。':
    'Could not reach the model endpoint. Check the API base URL and network.',
};

export function localeFrom(value: unknown): Locale {
  return value === 'en' ? 'en' : 'zh';
}
export function runWithLocale<T>(locale: Locale, fn: () => T): T {
  return context.run(locale, fn);
}
export function currentLocale(): Locale {
  return context.getStore() ?? 'zh';
}
// 按当前请求语言返回文案；缺少英文时退回中文，避免出现空消息。
export function localize(zh: string, enText: string): string {
  return currentLocale() === 'en' ? enText : zh;
}
// 按原文查表翻译；未收录的文本保持原样。
export function translate(message: string): string {
  return currentLocale() === 'en' ? (en[message] ?? message) : message;
}
