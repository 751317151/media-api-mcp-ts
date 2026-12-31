// 控制台与 MCP 服务会在启动时同步。测试只允许各用例显式设置的本机模拟连接。
for (const key of Object.keys(process.env)) {
  if (key.startsWith('MEDIA_API_WEBDAV_')) delete process.env[key];
}
