# 从 Python 0.1.1 迁移

TypeScript 版独立安装，可以保留 Python 环境和原始配置。建议先完成旧任务，再切换 MCP 客户端。本文所有命令均在 TypeScript 源码目录执行。

## 1. 准备

1. 在原客户端调用 `media_status`，用旧服务的 `media_recover` 处理仍有效的恢复码。旧版凭据、任务记录和未完成下载不会自动迁移。已落盘的原图无需转换。
2. 运行原服务的 `media-api-mcp config-path`，记下实际路径。默认是 `~/.config/media-api-mcp/config.json`。若使用自定义环境变量，请先记下源文件位置。
3. 执行 `npm ci`、`npm run build`、`node dist/cli.js self-test`。无需提供密钥。

## 2. 导入一份副本

下面的变量只在当前终端会话生效。若使用非默认的 Python 配置，把第一行换成实际源文件。源文件只读，新文件存在时 `init` 会拒绝覆盖。

### Windows PowerShell

```powershell
$old = Join-Path $HOME '.config/media-api-mcp/config.json'
$env:MEDIA_API_CONFIG = Join-Path $HOME '.config/media-api-mcp-ts/config.json'
node dist/cli.js config-path
node dist/cli.js init --from "$old"
node dist/cli.js doctor
```

### macOS 和 Linux

```bash
old="$HOME/.config/media-api-mcp/config.json"
export MEDIA_API_CONFIG="$HOME/.config/media-api-mcp-ts/config.json"
node dist/cli.js config-path
node dist/cli.js init --from "$old"
node dist/cli.js doctor
```

原版的基础配置和[多接口配置](../examples/profiles.json)可以原样导入。TypeScript [基础示例](../examples/basic.json)还包含独立的图生图路由。配置仍支持 `version: 1`。新配置可使用 `version: 2`。解析器会拒绝保留设备名、危险路径段、冲突请求头、部分保留字段及超过 4 MiB 的文件。导入失败时检查文件编码、模板和当前 [Schema](config.schema.json)。

使用环境变量的配置可以保留 `auth.key_env`，确保 MCP 进程也能看到该变量。系统凭据使用独立服务名 `media-api-mcp-ts`，执行 `node dist/cli.js set-key --profile studio`，为每个配置重新录入。`auth.type` 为 `none` 时无需设置密钥。运行 `doctor` 直到需要的接口就绪。

## 3. 保留原有调用方式

| Python 调用                                                      | TypeScript 行为                                                                                            |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `media_status`                                                   | 保留 `default`、`profiles`、`output` 和 `receipts`，增加不同媒体的 `outputs`                               |
| `media_generate_image`                                           | 保留 `prompt`、`profile`、`size`、`n`、`preview` 和 `project_dir`，传 `image` 或 `images` 时使用图生图配置 |
| `media_edit_image`                                               | 保留项目相对路径数组 `images`，支持 JSON 和 multipart                                                      |
| `media_recover`                                                  | 保留 `receipt`，仅能读取新服务签发的恢复码                                                                 |
| `files`、`events`、`errors`、`warnings`、`submitted`、`receipts` | 保留结构化字段，并补充 `status` 和 `media` 等元数据                                                        |

同一客户端使用原来的 `media_api` 名称时，请替换旧的启动命令。并行试用时可以把新条目命名为 `media_api_ts`，同时修改该条目下所有工具子表的前缀。`node dist/cli.js client-config codex` 或 `node dist/cli.js client-config json` 会打印当前机器的实际路径，不自动写入客户端。

## 4. 检查迁移结果

- 导入旧配置后不会自动开启图生图。进入“接口配置”，编辑支持参考图的接口并选择“图生图 / 图片编辑”，根据协议选择“共用接口”或“单独配置图片编辑接口”，核对上传路径、模型和图片格式，保存后使用 `media_list_models` 查询 `{"capability":"image_to_image"}`。已有图片编辑仍走 `images.edit`。多接口可以单独设置 `defaults.image_to_image`。详见[图生图的参考图格式](providers.md#图生图的参考图格式)。
- 重新连接，确认服务列出 20 个工具。调用 `media_status` 时传真实的项目根目录，核对输出路径与原配置相同。随后使用 `media_list_models` 核对模型名、默认路由和已配置凭据。
- 如果希望保留现有图片接口并添加音视频，可以运行 `node dist/cli.js console --root "D:/Projects/MyGame"`，进入“接口配置”，点击“添加接口”，依次选择 Runway 和 ElevenLabs 预设并分别保存。表单默认使用系统凭据库。如果选择环境变量，保存后重新生成客户端配置以同步变量名。“系统设置 → 高级 JSON”中添加的预设使用环境变量。
- 在多个配置支持同一操作时，使用 `defaults` 明确指定选择。例如给 `video` 和 `image_video` 绑定 `runway`，给 `speech`、`audio`、`music` 绑定 `elevenlabs`。在不确定模型或路由时先传明确的 `profile`。
- 遇到问题可恢复旧客户端条目和原来的环境变量。不要把包含 `videos`、`audio` 或 `defaults` 的新文件直接交给原版解析器。不要为验证切换结果重复提交付费请求。
