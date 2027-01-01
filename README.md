# Media API MCP · TypeScript

[English](README.en.md) · [从 Python 迁移](docs/migration.md) · [配置与扩展](docs/providers.md) · [JSON Schema](docs/config.schema.json) · [多媒体配置](examples/multimedia.json)

让 Agent 通过一个本地 MCP 服务使用你选择的媒体 API。支持文生图、图生图、图片编辑、文生视频、图生视频、语音、音效及原创音乐。每个操作都能指定不同的接口和模型。原始文件保存在调用项目中。

默认使用 stdio，客户端按需启动。可选的本机 HTTP 服务与中文管理控制台分别启动。无需运行 Python、Redis 或外部数据库。**没有内置 API 密钥。生成和上传可能收费，正式使用前请确认服务商、数据范围和计费。**

[优化路线图](docs/roadmap.md)

## 快速开始

在此仓库目录执行。需要 Node.js 24.2.0 及以上版本，建议使用 Node 24 的维护版本。Windows PowerShell 若限制执行 `npm.ps1`，可把下文 `npm` 写成 `npm.cmd`。

```shell
npm ci
npm run build
node dist/cli.js self-test
```

自检在临时目录启动一个本地模拟 API 和两个独立的 MCP 进程，检查 20 个工具、工作区隔离和重启恢复。它用恢复后的图片完成一次图生图，验证结果另存、原图不变，还会验证工作流重启后用 `recover_only` 只取回结果，重复取回不会提交下一步，随后继续执行并核对文件。合计四次模拟提交和两次查询。无需配置供应商或提供密钥。成功时看到 `PASS`。

如果拿到的是本地 npm 安装包，可以在独立的固定目录中运行 `npm install ./media-api-mcp-ts-0.2.0.tgz`，然后用 `node node_modules/media-api-mcp-ts/dist/cli.js self-test` 验证。下文所有 `node dist/cli.js` 命令相应替换为 `node node_modules/media-api-mcp-ts/dist/cli.js`。安装包包含编译后的服务和控制台，安装依赖时需要 npm 可用。

### 用表单添加 API

在终端运行 `node dist/cli.js console --root "D:/Projects/MyGame"`，把路径替换为已存在的媒体项目目录。打开程序打印的完整私有链接，选择 **接口配置 → 表单配置**。首次使用就会显示添加表单，无需执行 `init`。

1. 选择“自定义 · OpenAI 兼容”或服务商预设，确认接口名称和 API 基础地址。例如文生图地址为 `https://api.example.com/v1/images/generations` 时，基础地址填 `https://api.example.com/v1`，文生图路径填 `images/generations`。在“请求预览”中核对最终地址。
2. 选择 Bearer、自定义请求头或无需认证。使用“系统凭据库”时，只在 **API Key** 密码框内输入密钥本身，不加 `Bearer` 前缀。使用“环境变量”时只填写变量名。切换到环境变量或修改环境变量后，确保控制台和 MCP 客户端进程都能读取它。
3. 点击 **获取模型**，在列表里搜索模型 ID，选择要填入的位置，或手动填写。控制台按需请求基础地址下的 `GET /models`，例如 `GET /v1/models`。查询不会提交生成任务、保存草稿或写入密钥。可直接用新输入的 API Key 查询。使用新的环境变量绑定时请先保存接口。服务商未提供模型列表时仍可手填。
4. 勾选服务商支持的能力。能力专用模型优先于默认模型。点模型栏右侧的下拉按钮可从本次列表中选用，展开“请求与结果设置”可多选“其他模型 ID”。仅保存选中的模型，服务商返回的全部模型不会自动开放给 Agent。视频、音频等接口路径需按提供方文档核对。“媒体默认值与超时”可以设置尺寸、时长、音色等。需要自定义嵌套请求体或特殊参数时，保存接口后打开“接口 JSON”。
5. 点击“保存接口”。凭据就绪只表示本机能读取凭据或无需认证。保存不会向服务商发请求，也不验证远端权限。下次 MCP 调用会读取新配置。接入多个服务商后，在“系统设置 → 默认路由”中指定每项能力的首选接口。

密码框留空会保留同名同地址的系统凭据。改名、换基础地址后请重新配置凭据。删除接口时会保留系统凭据，如需清理请使用系统凭据管理器。删除最后一个接口时，当前配置会移到 `config.json.bak`。配置会影响所有使用该文件的工作区。

### 从 cURL 示例添加接口

在 **接口配置 → 表单配置 → 添加接口 → 导入 cURL** 粘贴一条 POST 示例。浏览器会在本机解析并清空输入，预览能力、请求地址、模型和认证类型。只点“填入表单”会更新草稿，核对后再点“保存接口”。导入不会执行命令、读取引用的文件或访问服务商。请先把真实密钥替换为占位符。请求头里的密钥、样例提示词和参考图文件名会被丢弃。请在表单中单独配置 API Key 或环境变量。

例如，按提供的梦马请求格式，可以粘贴下面的示例。

```bash
curl https://mengmaai.pro/v1/images/generations \
  -H 'Authorization: Bearer YOUR_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-image-2.6-flare","prompt":"示例","size":"1024x1024","n":1}'
```

- 已确认同一路径支持 multipart 上传时，勾选“同一路径也支持图生图”。默认最多 1 张参考图，可按服务商限制调整到 4 张。也可直接导入包含 `-F 'image=@example.png'` 或重复 `-F 'image[]=@example.png'` 的请求。实际参考图由 Agent 在调用时指定。
- 导入器仅保留示例中支持的请求字段，把 `n` 和参考图数量作为本地上限。可在“媒体默认值与超时”里调整图片响应格式，支持 `url`、`b64_json` 或省略该字段。保存后可用“接口 JSON”修改精简模板。非标准路径可先选“导入能力”。轮询、结果映射和计费需另行核实。
- 支持不超过 32 KiB 的单条 `curl` 或 `curl.exe`，使用单双引号、反斜杠续行、Bearer 或常见 API Key 请求头、JSON 或 `-F` 表单。带查询参数的地址、重定向、管道、读取外部请求体和未知选项会被拒绝。复杂接口请按[服务商配置说明](docs/providers.md)手动设置。

### 用参考图生成新图片

日常使用时，Agent 通过 MCP 直接传入已授权的项目图片。以下手动测试可跳过。

1. 打开 **接口配置 → 表单配置**，编辑支持参考图的接口，在“媒体能力”中选择 **图生图 / 图片编辑**。当两项使用相同的模型和上传协议时，选择 **共用接口**，只需配置一次。请求路径、参数或模型不同时选择 **单独配置图片编辑接口**。服务商只支持其中一项时选 **仅图生图** 或 **仅图片编辑**。已有单项配置会保持原样。核对图生图请求路径、模型、参考图格式和数量上限，再点“保存接口”。仅在服务商接受 0 到 1 的 `strength` 参数时启用重绘强度。[请求格式和字段说明](docs/providers.md#图生图的参考图格式)列出了常见配置。
2. 打开 **接口配置 → 测试接口**，将测试能力设为 **图生图**，选择接口与模型。拖入本机 PNG、JPEG 或 WebP，或从 **项目素材** 预览图片后点“用于接口测试”。最多 4 张，合计不超过 24 MiB。用缩略图上的箭头调整顺序。选择、预览和调整顺序都只在本机进行。
3. 输入提示词，例如“保留第一张的构图，把天空换成第二张的晚霞”。按模型能力调整输出尺寸、生成数量和其他参数。点 **检查并测试** 后核对发送地址、图片顺序、提示词、参数、轮询路径和结果字段。只有点 **确认发送测试** 才会向服务商发送原图及其元数据，可能产生费用。
4. 结果另存到项目图片目录。选“用这张图替换参考图”继续修改，原图保留，每轮都需重新确认。若请求中断，先查 **任务与用量** 和服务商记录，避免重复付费。

Agent 先用 `media_list_models` 查询 `{"capability":"image_to_image"}`，再给 `media_generate_image` 传入项目相对路径。`image` 和 `images` 二选一。以下两行是独立的调用示例，第二行假设使用[多媒体示例](examples/multimedia.json)中的参数定义。

```jsonl
{"prompt":"保留建筑轮廓，改成雨后的傍晚","image":"art/city.png"}
{"profile":"image_studio","prompt":"保留第一张的构图，参考第二张的色调","images":["art/city.png","art/light.webp"],"params":{"strength":0.65},"n":1}
```

`max_input_images` 限制参考图数，`max_count` 限制生成数量。省略参考图时使用文生图。`media_edit_image` 使用图片编辑配置。共用时两项仍分别写入 `images.from_image` 和 `images.edit`，MCP 工具、默认路由和测试入口保持独立。将不同的协议合并前请确认要保留的设置。只有服务商声明支持相应能力时才开启它，获取模型列表不会验证模型是否支持参考图。

### 在终端或通过文件接入

以下三种初始化方式任选一种。`init` 只创建新文件，已有配置请用控制台或编辑器维护。`node dist/cli.js config-path` 显示实际路径，默认是 `~/.config/media-api-mcp-ts/config.json`。如果设置了 `MEDIA_API_CONFIG`，它将覆盖默认位置，请使用独立的本机绝对路径。

**方式一，组合预设**

例如先用 OpenAI 生成与编辑图片、Runway 生成视频、ElevenLabs 生成音频。去掉不需要的预设，就不需要为其提供凭据。

```shell
node dist/cli.js init --preset openai,runway,elevenlabs --key-store
node dist/cli.js set-key --profile openai
node dist/cli.js set-key --profile runway
node dist/cli.js set-key --profile elevenlabs
node dist/cli.js doctor
```

`--key-store` 表示使用本机系统凭据库。`set-key` 在交互式终端隐藏输入，按配置名与基础地址分开保存。如果不加 `--key-store`，预设将从以下环境变量取值，跳过 `set-key`，在启动 MCP 客户端前设置需要的变量。只把变量名写入配置。

| 预设名 | 用途 | 环境变量 | 示例文件 |
| --- | --- | --- | --- |
| `openai` | 文生图、图生图、图片编辑 | `OPENAI_API_KEY` | [OpenAI](examples/openai.json) |
| `gemini` | 文生图、图生图、单图编辑 | `GEMINI_API_KEY` | [Gemini](examples/gemini.json) |
| `flux` | 异步文生图、图生图、单图编辑 | `BFL_API_KEY` | [FLUX](examples/flux.json) |
| `runway` | 文生视频、图生视频 | `RUNWAYML_API_SECRET` | [Runway](examples/runway.json) |
| `mengma` | 文生图、同路径图生图 | `MENGMA_API_KEY` | [梦马](examples/mengma.json) |
| `elevenlabs` | 语音、音效、音乐 | `ELEVENLABS_API_KEY` | [ElevenLabs](examples/elevenlabs.json) |

第一个预设成为全局默认。每种能力默认选第一个支持它的预设。也可以用 `profile` 指定服务商，用 `model` 选择已配置的模型。预设按文档编写并经本地模拟接口测试，未调用真实付费 API。请在正式使用前核对当前账号支持的模型、音色、参数和权限。`doctor` 只检查本地配置和凭据可用性。

**方式二，自定义图片接口**

```shell
node dist/cli.js init --base-url https://api.example.com/v1 --model your-model --profile studio
node dist/cli.js set-key --profile studio
node dist/cli.js doctor
```

用实际地址和模型名替换占位值。生成地址是 `/v1/images/generations` 时，基础地址应保留 `/v1`。初始化模板默认要求返回 URL，若模型只返回 Base64 且不接受 `response_format`，把 `images.response_format` 改成 `omit`。如果只支持文生图，请删除 `images.from_image` 和 `images.edit`。无需认证的本机 API 可用 `--auth none`，并跳过 `set-key`。参见[基础配置](examples/basic.json)、[原版多接口示例](examples/profiles.json)和[模板说明](docs/providers.md)。

**方式三，导入现有 JSON**

```shell
node dist/cli.js init --from ./examples/multimedia.json
```

将路径换成你的现有文件。多媒体示例使用占位地址，需要修改后才能访问。如已有 Python 服务，先阅读[迁移说明](docs/migration.md)。

### 注册到 Agent

```shell
node dist/cli.js client-config codex
node dist/cli.js client-config json
```

选择适合客户端的一种输出即可。命令只打印配置，不改客户端。Codex 使用输出中的 TOML，将 `[mcp_servers.media_api]` 及其工具子表合并到用户的 `~/.codex/config.toml`。已有同名服务时替换对应块，勿重复声明。其他客户端按自身格式合并 `mcpServers.media_api` 或逐项填写 stdio 的 `command` 与 `args`。

- 绝对路径指向当前 Node 和编译后的 `dist/cli.js`。移动安装目录后应重新生成。不要把服务工作目录锁定到 MCP 仓库。
- Codex 的输出会列出当前配置依赖的 API 环境变量名，以及当前进程已设置的 `MEDIA_API_CONFIG` 和 `MEDIA_API_TASK_KEY` 名称，不包含密钥值。若更新了变量名，请同步更新注册信息。普通 JSON 客户端需要自行允许这些变量传递给子进程。
- 连接后先对 Agent 说「用 media_status 检查当前项目的输出目录，再用 media_list_models 列出可用能力。不要提交生成请求。」注册后通常需要重连 MCP 或新开会话。
- 模型调用的授权由客户端控制。希望先试协议而不消耗额度，可以只运行 `self-test`。注册本身不会触发生成。

### 可选的本地控制台

```powershell
node dist/cli.js console --root "D:/Projects/MyGame"
```

将路径替换为已存在的媒体项目绝对路径。macOS 或 Linux 可用 `/Users/me/MyGame` 等。打开终端打印的**完整私有链接**，请勿分享。默认绑定 `127.0.0.1` 随机端口，按 Ctrl+C 退出。控制台与 stdio 可同时使用，不需要保持控制台在线。

控制台提供中英文界面，默认跟随浏览器语言。可用右上角语言按钮切换，或在私有链接的 `#` 之前附加 `?lang=en` 或 `?lang=zh`（例如 `http://127.0.0.1:1234/?lang=en#…`）；选择会保存在浏览器本地存储中。页面发出的本机请求附带 `X-Media-Locale` 请求头，服务端错误提示随之切换；MCP 与 CLI 的输出语言保持不变。右上角主题按钮可在跟随系统、浅色和深色之间切换，选择同样保存在本地存储中。

- **能力总览**可按图片、视频和音频筛选，查看模型、凭据和任务方式。
- **接口配置**按服务商管理地址、凭据、接口并发、模型、能力、请求路径、轮询和超时。选择已保存的接口后，点“接口 JSON”可单独编辑该接口的模板，点“测试此接口”只列出该接口的模型和能力。各接口的测试草稿相互独立。
- **系统设置**可以从侧栏打开，也可以在私有链接末尾添加 `/settings`。“通用设置”管理进程并发、提交历史、输出目录和共享预算。“默认路由”选择全局默认接口和各能力的首选接口。两页分别保存，切换菜单会保留草稿。
- **系统设置 → 高级 JSON**用于导入整份配置、合并预设或载入示例。请勿在 JSON 中填写密钥。放弃草稿、删除接口和更改接口基础地址等操作会先弹窗确认。
- **系统设置 → 备份与恢复**展示本机文件位置。“恢复上一份备份”仅在 `config.json.bak` 通过配置校验时显示。确认时请核对备份时间、大小和历史保留期。恢复前服务会在写锁内重新核对当前文件和备份的修订号。任一版本变化都会停止恢复并保留草稿。恢复成功后，原配置成为新备份。删除最后一个接口后没有当前文件，此时恢复会移除已使用的备份，直接新建配置则保留旧备份。
- **接口配置 → 测试接口**可测试已保存的图片、视频、语音、音效和音乐能力。只有图生图、图片编辑和图生视频需要参考图。确认后会发送真实请求，可能产生费用，结果写入项目。私有链接末尾加 `/test` 直接打开测试页，旧的 `/studio` 仍可用。
- **任务与用量**中的恢复码和提交记录可独立翻页，每页 10 项。存在活动请求或待处理回执时，页面会刷新当前页、总数、共享预算和最近 7 个 UTC 自然日的费用趋势。切换到其他页面后暂停刷新。展开“结果文件”时，控制台会重新核对文件版本。文件被替换、删除或记录过期后，原关联不再显示。
- **项目素材**支持按文件名、类型、标签筛选，按最新、大小或文件名排序。每次加载 120 项，最多跨页选择 120 项。按最新或大小排序时，每个控制台最多缓存一份 5 万项以内的排序结果，最长 30 秒。续页仍核对目录、标签和当前页文件信息。刷新第一页会重新读取。“加载更多”从上一页末尾的排序位置继续。期间删除已加载的文件不会跳过后续素材。要查看排到前面的新文件，请重新加载列表。刷新列表、切换筛选或排序会清空选择。批量应用或清除标签时，每批最多并行校验两项，并遵守全局 `max_concurrency`。全部通过后才在一个事务中写入。校验失败或写入前中止时整批保留原标签。
- **本地预览**支持不超过 24 MiB 的图片和不超过 96 MiB 的音视频。图片使用缩略图。音视频由浏览器按需读取，支持拖动播放，具体格式取决于浏览器。预览还可以查看来源和编辑标签。播放授权仅适用于当前文件版本，依赖本机浏览器的临时 Cookie，关闭预览时撤销。闲置超过 15 分钟后请重新打开预览。

任务列表只对 `cancellable: true` 的回执显示“取消任务”，操作前需再次确认。恢复操作仍由 Agent 工具执行。表单中的密钥只经受保护的本机接口写入系统凭据库，服务不会向浏览器返回已保存的密钥。

### WebDAV 配置同步

可以把 `config.json` 同步到支持 WebDAV 的远端存储，在另一台设备继续使用同一份配置。在 **系统设置 → WebDAV 同步** 填写连接。尚未创建接口时也能先保存连接，再拉取已有配置。

1. 填写 WebDAV 根地址和相对文件路径，例如 `https://cloud.example/dav` 和 `work/media.json`。匿名访问时用户名和密码都留空，使用账号时填写两项。
2. 点“测试连接”核对地址和认证。测试只读取文件状态，不保存连接，也不上传配置。未找到文件时请核对路径和写入权限。
3. 点“保存 WebDAV 设置”。地址、路径和用户名保存在配置旁的 `config.json.webdav-settings.json`，密码仅存入本机系统凭据库。控制台和 CLI 共用该连接。地址、路径和用户名不变时可以留空沿用已有密码，修改任意一项后需要重新输入密码。系统凭据库不可用时可以使用下方环境变量。
4. 保存后点 **立即同步**。每次最多执行一个方向。仅本机变化时上传，仅远端变化时拉取，两端版本一致时跳过。两端都改过或无法核实版本时，请手动选择方向。

单独点 **上传到 WebDAV** 或 **从 WebDAV 拉取** 时，确认框会重新读取远端文件的修改时间（`Last-Modified`），按本机时区显示。首次上传或服务器未返回有效时间时会明确提示。确认期间远端版本发生变化，需要重新核对。“清除连接”会删除本机连接及其登录密码和同步密码，保留本地媒体配置、接口密钥和远端文件。

**加密同步 API 密钥** 默认关闭。开启后，远端文件包含加密的媒体配置和已保存在本机系统凭据库中的对应 API Key。环境变量只同步变量名。WebDAV 登录凭据、同步密码、任务密钥、媒体文件和历史记录都留在本机。

1. 在有完整密钥的设备上勾选 **加密同步 API 密钥**，连续输入两次至少 4 个字符的独立同步密码，保存设置。短密码容易被猜中，建议使用较长的随机密码并保存在密码管理器中，遗失后无法从云端找回。
2. 建议使用新的远端文件路径，点击 **立即同步**。要替换已有普通配置，先核对两端，再选择 **上传到 WebDAV → 强制上传**。更换同步密码或改回普通配置时，请使用新路径。原加密文件会保留。
3. 在 B 设备保存同一 WebDAV 连接。检测到加密文件后，控制台会提示 **解锁 WebDAV 配置**。输入 A 上传时使用的同步密码，点击 **解锁并同步**。新设备或只有远端更新时会安全拉取。两端都有修改、没有共同记录、已有不同密钥或需要清理历史时，先手动核对。匹配接口的 API Key 写入本机系统凭据库。`.bak` 仅备份配置，不还原密钥。
4. **在此设备记住密码** 默认勾选，下次启动可自动解锁。取消勾选时密码只在当前控制台进程中生效，重启需要重新输入。环境变量连接仅支持临时解锁。选择 **稍后处理** 会保留本机配置、暂停同步。在 **系统设置 → WebDAV 同步** 可再次解锁。输错密码不会更新连接、密钥或配置。

加密使用 scrypt 派生密钥和 AES-256-GCM，每次上传使用新盐和随机数。加密文件上限 8 MiB，解密后配置上限 4 MiB、密钥列表上限 1 MiB。密码错误、文件损坏或格式不符时停止拉取，禁止回退到明文。保存密码和同步 API 密钥需要本机系统凭据库。请先升级所有使用同一文件的客户端。

**自动同步** 默认开启。启动控制台或 MCP 服务（stdio、HTTP）、保存连接时，检查一次远端版本并按需拉取。控制台保存或恢复配置后等待 3 秒，合并连续修改并按需推送。加密同步时只改 API Key 也会触发推送，`set-key` 会在退出前尝试一次。空闲时不轮询远端。常驻服务要获取其他设备的更新，或用外部编辑器修改文件后，请点 **立即同步**。网络失败时后台依次等待 15、30、60 秒重试，之后保留本地文件并提示手动处理。

在同一浏览器打开同一控制台的多个标签页时，保存配置、修改连接或手动同步会通知其他页重新读取本机状态。通知只包含变更类型。其他页更改连接时，未编辑的表单会自动更新。若本页有连接草稿或已输入密码，请先记录修改，再点“刷新 WebDAV 状态”并确认放弃草稿。

| 与上次同步相比 | 自动同步行为 |
| --- | --- |
| 只有远端变化 | 先备份本机配置，再拉取远端版本。未保存的编辑留在表单中，遇到过期提示时请先记录修改再重置 |
| 只有本机变化 | 使用上次核实的强 ETag 条件上传。远端版本有变时停止覆盖 |
| 两端都变化 | 两份都保留。点击“处理同步冲突”，核对后手动拉取或确认强制上传 |
| 本机没有配置 | 新设备可自动拉取。删除最后一个接口后若仍有 `.bak`，请手动拉取或恢复备份 |
| 远端没有配置 | 下次保存时创建，也可点击“立即同步” |
| 已有两份配置，缺少共同记录或强 ETag | 暂停自动覆盖，请先手动核对 |

同步依据本地 SHA-256 修订号和远端强 ETag 判断，无需对齐设备时钟。拉取可能清理历史记录，或会把已有环境变量密钥绑定到新地址时，需要核对后手动拉取。关闭自动同步后仍可手动同步。旧单向设置继续有效，在新版表单保存后按统一开关执行。

已有环境变量仍可使用。设置 `MEDIA_API_WEBDAV_URL` 后，控制台和 CLI 优先使用整组环境变量，表单变成只读。移除该变量后重启控制台即可恢复本机表单。密码不会出现在浏览器响应、配置文件或同步记录中。

| 变量 | 说明 |
| --- | --- |
| `MEDIA_API_WEBDAV_URL` | 远端根地址，必须为 HTTPS；仅本机回环地址（`127.0.0.1`、`localhost`、`::1`）允许 HTTP。地址不能包含用户名、密码、查询参数或片段 |
| `MEDIA_API_WEBDAV_USER`、`MEDIA_API_WEBDAV_PASSWORD` | 可选的 Basic 认证凭据，必须同时设置 |
| `MEDIA_API_WEBDAV_PATH` | 可选的远端文件路径，默认 `media-api-mcp-ts-config.json`；逐段编码，禁止 `.`、`..` 和空段 |
| `MEDIA_API_WEBDAV_AUTO_SYNC` | 统一开关，默认开启，接受 `1`、`true`、`0`、`false`。优先于旧版分方向开关 |
| `MEDIA_API_WEBDAV_AUTO_PULL`、`MEDIA_API_WEBDAV_AUTO_PUSH` | 兼容原有单向设置，已取消定时检查，可移除 `MEDIA_API_WEBDAV_INTERVAL_MINUTES` |

```shell
node dist/cli.js webdav status
node dist/cli.js webdav push
node dist/cli.js webdav pull
```

每次远端请求超时为 15 秒，拒绝重定向。

- **上传**使用已保存的配置和所选加密设置。上传前和上传期间输入的草稿都会保留。创建远端文件使用 `If-None-Match: *`，覆盖已存在的文件使用 `If-Match`。
- **首次覆盖或发生冲突时**，核对两端后可选择“强制上传”或执行 `node dist/cli.js webdav push --force`。覆盖前会读取并验证远端文件，强制上传也不能绕过解锁或强 ETag 校验。服务未提供强 ETag 时可拉取或创建新文件，请换路径上传。
- **手动拉取**在控制台确认后会放弃当前草稿并替换本地文件。控制台和 CLI 都会先检查实际字节数、UTF-8、JSON 和配置结构。媒体配置超过 4 MiB 或校验失败时，本地配置、备份和同步记录保持原样。成功后，替换前的配置保存在 `config.json.bak`。
- **拉取涉及历史清理时**，控制台会额外提示影响范围。CLI 会停止并给出确认值。核对保留天数后，用提示中的值替换 `<token>`，执行 `node dist/cli.js webdav pull --confirm-history <token>`。确认只适用于该本地路径及核对过的两份内容。任一份变更后请重新拉取并核对，即使远端没有 ETag 也一样。`--force` 仅用于上传，无法跳过清理确认。
- **同步状态**依据 `config.json.webdav.json` 中的目标地址、路径、远端强 ETag 和本地修订号判断。只有两端版本都匹配时才显示已同步。若传输完成后记录写入或状态刷新失败，请先核对两端配置。

## 20 个 MCP 工具

在已保存接口的“接口 JSON”中，可用 [model_settings 示例](examples/model-settings.json) 给同一接口的不同模型设置尺寸、数量、价格和标签。例如，Agent 可先用 `media_list_models` 查询 `{"capability":"image","tag":"draft"}`，再用 `media_validate_request` 检查选型原因 `selection_reason` 和费用。`enabled` 表示本地启用，`configured` 表示凭据检查通过，`remote_verified:null` 表示未验证远端权限。默认模型停用时需要显式选用其他模型。

| 工具 | 主要输入 | 行为 |
| --- | --- | --- |
| `media_status` | `project_dir` | 本地检查配置、输出目录与恢复码 |
| `media_list_models` | 可选 `profile`、`capability`、`model`、`tag` | 离线列出配置的模型、参数、限制、异步和取消能力 |
| `media_generate_image` | `prompt`，可选 `image` 或 `images`、`size`、`n`、`preview` | 带参考图走图生图，省略时走文生图 |
| `media_edit_image` | `prompt`、`images` | 上传 1 至 4 张项目内图片，具体数量依接口而定 |
| `media_generate_video` | `prompt`，可选 `image`、`duration`、`size`、`fps` | 无图用文生视频，有图用图生视频 |
| `media_generate_speech` | `text`，可选 `voice`、`speed` | 合成语音 |
| `media_generate_audio` | `prompt`，可选 `duration` | 生成音效或其他音频 |
| `media_generate_music` | `prompt`，可选 `duration` | 按描述生成原创音乐 |
| `media_get_task` | `task_id` | 默认查询一次，就绪时下载结果 |
| `media_recover` | `receipt` | 继续查询或下载已有任务，默认等待，只有 GET |
| `media_cancel_task` | `task_id` | 仅在接口配置了取消操作且用户已授权时使用，不保证退款 |
| `media_plan_workflow` | `workflow_id`、`steps` | 离线检查步骤、费用、跨接口传图和恢复状态 |
| `media_run_workflow` | 原计划参数、`plan_id`，可选 `recover_only`、`allow_cross_profile` | 执行已批准的工作流，或只取回已提交的结果 |
| `media_list_tasks` | 可选 `status`、`offset`、`limit` | 本地查询可恢复回执、进度、建议查询和过期时间 |
| `media_set_asset_tags` | `asset_id`、`tags` | 替换本地标签，空数组清除。不会上传或改写素材 |
| `media_list_assets` | 可选 `kind`、`tag`、`query`、`date_from`、`date_to`、`cursor`、`offset`、`limit` | 按文件名中的 UTC 时间倒序分页查询项目生成结果，可用日期前缀或文件名片段筛选 |
| `media_get_asset` | `asset_id`、可选 `preview` | 读取已发布素材元数据，图片设 `preview:true` 时附 JPEG 预览 |
| `media_validate_request` | `tool`、`arguments` | 离线检查一个生成工具的完整参数、模型、凭据、素材和单次预估费用 |
| `media_history` | 可选 `limit`，默认 20，最多 100 | 本项目提交记录及估计费用 |
| `media_usage` | 无 | 读取共享预算上限、今日和本月已记录费用及剩余额度，并按接口返回 `profiles` 拆分，无需项目目录，不访问服务商 |

生成工具通用参数有 `project_dir`、`profile`（别名 `provider`）、`model`、`params` 和 `wait`。`params` 仅接受本地配置声明的字段。时间单位为秒，尺寸使用 `宽x高`。模型和能力目录来自本地配置，不访问服务商的计费或模型列表接口。

### AI 查找、检查和复用素材

例如，用 `media_list_assets` 传入 `{"kind":"image","date_from":"2026-12-01","date_to":"2026-12-07","limit":10}`，列出该周发布的图片。起止日期均包含当天，可单独指定，按文件名中的 UTC 日期筛选，文件修改时间不影响结果。

翻页时保留原筛选条件，把响应的 `next_cursor` 原样传给下一次调用的 `cursor`，直到返回 `null`。页长可以调整。删除已读素材或游标对应的文件后，仍可从原位置续读。想看排在前面的新文件，或切换项目、输出目录和筛选条件时，应重新查询第一页。旧客户端仍可使用 `next_offset` 和 `offset`。两种参数同时传入时以游标为准。

音视频共用目录时，`.webm` 只列为视频，`.weba` 列为音频。旧版的 `.webm` 音频仍可在独立音频目录中读取。共用目录下请重新列出素材以取得视频 ID。读取旧标签时合并去重，保存或清空标签时统一更新。

1. 调用 `media_list_assets`，例如 `{"kind":"image","limit":10}`。只列配置输出目录内符合本服务命名规则的普通文件。`query` 按文件名片段筛选，忽略首尾空格和大小写，例如 `PNG` 或 UTC 日期 `20261229`。标签仍区分大小写。
2. 用 `media_get_asset` 传 `{"asset_id":"上一步返回的 ID","preview":true}` 获取图片尺寸和 JPEG 缩略图。默认仅返回元数据。WAV、FLAC、MP4、M4A 和 MOV 在容器提供可用时长时返回 `duration_seconds`，缺失时表示未知。素材 ID 绑定当前项目、类型及相对路径，移动、删除或更改输出目录后请重新查询。相同位置替换文件后请重新确认内容。
3. 用 `media_validate_request` 传 `{"tool":"media_generate_video","arguments":{"image":"图片的 asset_id 或相对路径","prompt":"缓慢推进镜头"}}`。多工作区时在 `arguments` 中指定 `project_dir`。本地检查凭据可读性、路由、参数、参考图和请求组装，不创建输出目录、不发送请求。`estimated_usd` 是配置的每次提交估价，`null` 表示未知。预检无法保证写入权限或远端可用性。
4. 获得上传授权后，把同一份 `arguments` 传给目标生成工具。图片的 `image` 或 `images`、视频的 `image` 都能使用图片 ID。正式提交时会重新检查配置与文件，预检不会锁定它们。

### 调用示例

每一行是对应工具的 JSON 参数。仅在用户授权后提交生成或上传。多工作区时还要传 `project_dir`。

```jsonl
{"profile":"openai","prompt":"一盏黄铜提灯，深蓝背景","size":"1024x1024","n":1,"preview":false}
{"profile":"gemini","prompt":"将灯罩改为琥珀色","images":["art/lamp.png"]}
{"profile":"runway","prompt":"缓慢推镜，灯光渐亮","image":"art/lamp.png","duration":5,"wait":false}
{"profile":"elevenlabs","text":"欢迎来到海边灯塔。","speed":1}
{"profile":"elevenlabs","prompt":"轻风吹过松林的环境声","duration":8}
{"profile":"elevenlabs","prompt":"原创轻音乐，木琴与柔和的弦乐","duration":20}
```

图像默认等待任务，异步视频、音频默认先返回 `pending` 和本地 `task_id`。等候 `poll_after_seconds` 指示的时间，再用 `media_get_task` 查询同一项目的任务。`wait:false` 不会把同步接口变成异步接口。后台轮询默认关闭。断开客户端后，可凭任务码恢复，也可以单独启动[后台进程](#标签任务恢复和共享限额)。

所有生成结果同时包含可读文本和 `structuredContent`。`files` 是本次新保存文件的绝对路径，`media` 含文件大小、媒体类型和路径。生成或恢复成功后，`media[i].path` 是绝对路径，`media[i].relative_path` 使用正斜杠。获得上传授权后，可把同一项目的图片相对路径直接传给下一次图生图或图生视频的 `image` 参数。`events` 提供阶段耗时，`submitted` 表示是否尝试提交，`warnings`、`errors` 和 `receipts` 分别表示警告、错误和可恢复记录。图片默认返回最长边不超过 896 像素的 JPEG 预览。禁用 `preview` 不影响原图。

### 避免重复提交

生成和编辑工具可传 `request_id`，例如 `{"prompt":"橘猫","request_id":"cat-scene-001"}`。每次有意生成新版本时用新的 ID。建议客户端使用 UUID。支持 8 到 128 位字母、数字、下划线和短横线。预检不占用 ID，也不检查其是否已使用。

- 同一配置文件、同一项目的调用共享 SQLite 记录。带 ID 的请求在发出前先登记，数据库不可用时拒绝提交。独立于 `history_days`，防重记录保存 ID 和有效输入的摘要、时间、原始提交状态。关联记录保留阶段、进程、截止时间及保存数量，文件关联受历史期限限制。防重记录满 7 天后在下一次任务清理时移除。
- 相同 ID 返回 `duplicate_request`，输入变化返回 `request_id_conflict`，均不重发。`original_submission_status` 仅反映首次调用结束时的状态，`unconfirmed` 表示仍在执行或结果不明。用 `media_status`、`media_history` 和项目素材核对，异步任务按回执查询。禁止自动换 ID 重试。
- 生成失败时查看 `error_code` 和 `next_action`。`submission_uncertain` 需要核对服务商记录，`recoverable` 或 `partial_result` 先检查已保存文件和回执。未传 ID、删除数据库、不同配置或超出保留期的请求不共享此保护。原始 ID 不发给服务商，本地去重无法保证服务商账单只扣一次。
- 服务商明确支持时，可在对应能力的“请求与结果设置”里指定“生成请求幂等头”。默认关闭。只有配置了 `idempotency_header` 且调用带 `request_id` 时，生成 POST 才发送按配置路径、项目和 ID 派生的键。详见[服务商配置](docs/providers.md)。
- 可定位的参数错误返回 `error_field`，例如 `size` 或 `images[1]`。预检嵌套参数带 `arguments.` 前缀。未知参数名和参数值不会回显。

### 费用和素材来源

按 `Ctrl+K`（macOS 用 `⌘K`）搜索并跳转到 **项目素材**。默认的瀑布流保留图片比例，也可以切换到方形网格或列表。列表每行的勾选框右侧显示图片缩略图。浏览器会记住视图、模糊保护和侧栏折叠状态。

三种视图都支持“模糊保护”。开启后，第一次点击只显示当前图片的清晰缩略图，再次点击才打开详情。勾选素材不会解除模糊。重新开启保护或重新进入素材页时，图片会恢复模糊。

点击缩略图可查看尺寸、格式、提示词和生成来源，也可以下载原图。用 `←`、`→` 切换当前已加载的素材。再点预览图进入大图，可滚轮或双指缩放、拖动、旋转。按 `0` 适应窗口、`1` 查看原始大小、`R` 旋转，按 `Esc` 逐层返回。

在详情中切换素材时，每项未保存的标签会暂存到关闭预览为止。保存单项标签后，如果素材仍符合当前筛选条件，已加载的页面和勾选会保留。移除当前筛选的标签会重新查询列表并清空勾选。

开启提交历史时，新生成和编辑的图片会在本机单独保护并保存提示词，沿用任务密钥或系统凭据保护机制。仅本机控制台在核验项目、文件版本和保留期后读取提示词，支持复制。旧图、外部文件、历史已清理或无法读取保护记录时，提示词不可用。提示词不会随 WebDAV 同步，也不会出现在 MCP 素材和历史查询结果中。

- 控制台确认页和 `media_validate_request` 按一次生成 POST 估价。模型的 `cost_usd` 优先，省略时沿用操作默认价，显式 `null` 表示未知，`0` 表示配置为零。预检返回 `estimated_usd`、`price_source`。启用预算时，`budget.daily_remaining_usd` 和 `monthly_remaining_usd` 是按 UTC 计算的共享剩余额度，未设对应上限时为 `null`。仅限制数量或时长无需定价。预检不预留额度，提交前会重新核算。实际费用以服务商账单为准。
- 在“任务与用量”展开“结果文件”，或调用 `media_history` 查看当前项目的提交记录。每条记录的 `assets` 列出仍可核实的文件。已定价合计为 `estimated_usd`，未知笔数可用 `total - priced` 计算。
- `media_usage` 和 `media_list_models` 无需向客户端查询 MCP 工作区。`media_usage` 返回共享预算、今日和本月的费用与余额、按接口拆分的 `profiles` 和最近 7 个 UTC 自然日的 `daily`。未设置上限的周期，余额为 `null`。配置预算后，`media_status` 也返回 `budget.profiles` 用量分项，顶层 `profiles` 仍用于描述接口能力。
- 在“项目素材”打开文件，或用 `media_get_asset` 查询 `provenance`。来源可核实时，`history_id` 对应提交记录的 `id`，`inputs` 按原顺序列出直接参考素材。外部上传只标记 `external`，无法再确认的参考素材标记 `unavailable`。旧文件或缺少历史记录时返回 `status: unknown`。
- 关联按 `history_days` 保留，设为 0 时不新增来源记录。文件版本用本机文件标识、时间和大小核对，无法证明文件内容从未改变。移动、替换或更改文件元数据可能使关联失效。
- **缩短保留期会永久清理记录。** 在表单或高级 JSON 保存、恢复备份或拉取 WebDAV 配置时，请核对确认框中的天数。省略 `history_days` 按 30 天计算。删除最后一个接口后重建配置时，旧历史也可能受影响。确认后，使用该配置的所有项目都会清理超期的提交历史和素材关联。设为 `0` 会立即清空并关闭历史。配置备份无法恢复这些记录。
- 清理后即使重新开启历史，清理前已在运行的任务也不会补写已删除的关联。项目文件、防重记录、预算和有效回执继续保留。直接编辑配置文件时没有确认弹窗，任务进程读取新设置后会按新期限清理。
- 如果提示“配置已保存，但历史清理未完成”，请先检查本地数据库并刷新控制台，让服务按已保存的期限重试清理。无需重新保存或再次拉取。

**断线后查询**　例如调用 `media_status` 并传入 `{"request_id":"cat-scene-001"}`。查看返回的 `submission.phase`、`elapsed_ms`、`assets`、`receipts` 和 `next_action`。查询仅读本地记录，不会补发生成请求。省略 ID 仍返回常规状态。

- 控制台在确认时把随机 ID 保存到当前标签页的会话存储。刷新后打开“任务与用量”查看最近一次测试。新标签页或端口变化时可用原 ID 通过 MCP 查询。浏览器禁用标签页会话存储时，当前私有链接仍可打开，无法保存请求 ID 的测试会在发送前停止。
- “最近一次测试”在测试页和任务页可见时，等待处理期间每秒查询一次本地状态，按回执恢复期间每 5 秒复查一次。后台完成后自动显示结果，发起取消后同步刷新回执和最近一次测试。标签页隐藏时暂停，恢复可见时立即复查，进入终态后停止。
- 恢复页面后，如果查询失败或暂时查不到记录，控制台会在 1、2、4、8 秒后重试本地查询。也可点“查询本地状态”。重试不会重新生成或取消任务。
- 发送前断开会中止本次操作。进入发送阶段后，原控制台服务继续等待和另存，直到完成或超时。请保持服务进程运行。MCP 客户端的取消行为不变。
- `waiting`、`downloading`、`saving` 表示仍在处理。`recoverable` 时按回执的 `resume_with` 和最早查询时间恢复。`completed` 时查看素材和相对路径。关闭历史或文件变动后请到项目素材核对。
- `uncertain` 或 `unknown` 时先核对项目文件和服务商账单。进程退出且没有有效回执时，无法取回丢失的同步响应。每次重新确认都是新的付费请求。

## 文件、隐私和恢复

1. **项目范围**。用 `project_dir` 指定项目根目录，客户端声明了 MCP roots 时路径必须在其中。只有一个根时可省略，多根须指定。没有 roots 时尝试从工作目录向上寻找项目标志，找不到会拒绝提交。不能把安装目录、配置目录、主目录或磁盘根当作输出项目。
2. **本地文件**。默认写入项目的 `art_source/images`、`art_source/videos` 和 `art_source/audio`。使用唯一文件名，先验证再发布，需本地文件系统支持硬链接。MCP 的图片输入接受项目内相对路径或当前项目的图片素材 ID。控制台还可通过文件选择器上传本机图片，服务不另存输入副本。上传原始字节包括潜在元数据，文件名使用匿名编号。只上传用户允许的文件。
3. **限制**。静态 PNG、JPEG、WebP，每张最多 16,777,216 像素，每次输入合计和单张输出上限为 24 MiB。视频支持 MP4、MOV、WebM，默认上限 1024 MiB。音频支持 WAV、MP3、AAC、M4A、FLAC、Ogg、WebM，默认上限 256 MiB。音视频执行容器特征检查，不做完整解码和转码。JSON 响应上限为 96 MiB，大文件优先采用 URL 或二进制流。
4. **传输**。生成和取消请求不会自动重发，也不自动切换服务商。任务查询、结果读取和下载遇到临时 HTTP 错误时最多连续重试两次。服务商要求等待超过 5 秒时，本次自动重试停止。第三方素材下载只接受公网 HTTPS 标准端口，最多三次重定向，不附带 API 密钥或 Cookie。连接中断时可在单次调用内通过 Range 续传并核对重叠字节。若服务商忽略 Range 则重新下载。重新连接后下载从头开始。
5. **恢复**。轮询 ID 和下载地址取得后会尝试保存受保护的恢复记录。默认有效期图片 1 小时，音视频 24 小时，链接可能提前失效。Windows 使用 DPAPI，其他平台使用系统凭据库。无凭据库的主机可以由秘密管理器提供固定的 `MEDIA_API_TASK_KEY`，格式为 32 个随机字节的标准 Base64。服务进程重启后仍需同一密钥。若记录无法保存，工具会发出警告，异步请求将尽量在调用内等待。
6. **批量任务**。同批最多并行下载两个文件，先处理内联结果，按服务商原顺序返回。内联无效时可用对应 URL。返回数量过多会拒绝整批，部分成功时 `isError` 仍为真。请先看 `files` 和 `receipts`，用每个恢复码分别调用 `media_recover`。同一个码不能并发使用。恢复依赖稳定的数组位置，已完成位置会被跳过。不要为补齐缺失结果自动重发生成。
7. **记录与计费**。SQLite 存放在配置文件旁，按配置路径和项目隔离。用量历史默认保留 30 天，不保存 API 密钥。受保护的图片提示词随提交历史一同清理。`cost_usd` 是每次提交尝试的固定估计值，未配置时未知。失败或取消也可能计费，以服务商账单为准。未收到任务号、URL 或完整 Base64 时可能无法恢复，先检查服务商记录。

### 可选的本机 HTTP 模式

将至少 32 个可见 ASCII 字符的随机令牌放入 `MEDIA_API_HTTP_TOKEN`。该令牌用于本机 MCP 鉴权，与服务商密钥分开。随后执行下列命令。

```shell
node dist/cli.js serve-http --root "D:/Projects/MyGame" --port 8787
```

客户端选择 Streamable HTTP，连接 `http://127.0.0.1:8787/mcp`，配置对应的 Bearer 令牌。服务采用无状态 JSON POST，项目受 `--root` 限定。请勿对外暴露 HTTP 或控制台，也不要将控制台私有链接填入 MCP 地址。

## 排查和开发

| 现象 | 操作 |
| --- | --- |
| 客户端找不到工具 | 先跑 `self-test`，核对 `client-config` 打印的绝对路径，重新连接客户端 |
| 终端能用，Agent 找不到凭据 | 核对进程账户、环境变量转发和 `config-path`。GUI 客户端可能需要重启 |
| 返回 400 或 422 | 核对模型、地址前缀、请求体、尺寸和时长限制，检查是否应移除 `response_format` |
| 提交后超时或结果解析失败 | 先查 `media_status` 和供应商任务记录。核对 `poll` 和 `result`，让客户端超时大于配置的 `timeout` |
| 配置保存冲突 | 保留草稿，刷新后合并外部修改。持有进程已退出的陈旧 `.lock` 会在下次保存时自动清理；若锁内进程仍存在或锁文件为空，按提示确认后删除同目录 `.lock` 再重试 |
| 下载被拒绝 | 必须使用公网 HTTPS 链接，或改用 Base64、二进制响应、固定同源 `content_path` |

```shell
npm run check
npm run schema
npm run test:ui
npm run test:package
npm pack
```

`check` 包含前后端类型检查、Biome、构建、配置 Schema 一致性检查、覆盖率测试及真实 stdio 离线自检。`test:ui` 使用本机 Chromium、Edge 或 Chrome，可通过 `MEDIA_TEST_BROWSER` 指定路径。`test:package` 在临时目录安装本地包并检查 CLI、示例、静态资源和 MCP。`npm pack` 生成本地安装包。更新时重新执行 `npm ci` 和 `npm run build`，然后重连。卸载时移除客户端注册和安装目录，再按需处理用户配置、凭据和任务记录。项目中的媒体文件独立保留。

`npm run bench:local` 用临时数据比较 2,400 个素材的控制台续页和 MCP 标签读取，以及 10,000 条回执的后台筛选、MCP 分页和 `in_use` 查询（0 或 5 条占用）。先预热并核对结果一致，再交替运行两种方案各 9 次，报告中位耗时。

**Verify MCP** 工作流默认在 Ubuntu、Windows 和 macOS 上依次执行 `check`、`test:package` 和 `test:ui`。若默认 macOS 执行器长时间排队，可在 GitHub Actions 的 **Verify MCP → Run workflow** 中把 `macos_runner` 从 `macos-latest` 改为 `macos-15` 或 `macos-26-intel`，重新运行三平台矩阵。

## 标签、任务恢复和共享限额

- 给 `media_set_asset_tags` 传 `{"asset_id":"上次生成的 ID","tags":["封面","定稿"]}`，再用 `media_list_assets` 查询 `{"tag":"定稿","kind":"image"}`。最多 16 个标签，每个最多 48 个字符，去重后整组替换。标签区分大小写，随项目和素材路径保存在配置旁的 SQLite，独立于历史保留期。请勿写入敏感信息。同路径替换文件会继承标签。
- `media_list_tasks` 支持 `pending`、`in_use`、`download`，只返回未过期回执。`created`、`expires`、`next_poll_at` 为 Unix 毫秒，`progress` 为百分比。旧回执或服务商未提供的信息可能为空。已结束的提交可查 `media_history`。
- `cancellable` 表示当前是否具备取消条件。只有未被占用、仍在轮询、原回执支持取消，且当前输出目录、查询路径、取件路径、取消路径和方法均匹配时才为 `true`。已生成待取件、下载中、配置不匹配或缺少能力记录时为 `false`。旧回执在正常领取时补记能力。实际取消仍会重新校验回执与配置，结果及费用以服务商为准。
- 异步提交、查询、取消或下载遇到有效的 `Retry-After` 时，等待截止时间随回执保留，重启后仍有效。提交或轮询成功但任务未完成，且服务商要求继续等待超过 5 秒时，有回执的任务即使设了 `wait:true` 也会返回 `pending`。按 `poll_after_seconds` 等待，出错时查看 `retry_after_seconds`。若 `next_poll_at` 已达到或超过 `expires`，请核对服务商记录，避免重复提交。
- `content_pending: true` 表示生成已完成，仍有结果待取回。任务列表保留 `status: pending` 和 `kind: poll`，清除生成进度并禁用取消。按 `poll_after_seconds` 或 `next_poll_at` 提示，用原回执恢复。配置了 `poll.content_path` 时直接取件。结果随轮询响应返回但缺失或不完整时，恢复会再次 GET 原任务地址，跳过已处理的结果，不会重新提交生成。提前恢复或本地拒绝取消不会改写耗时。
- `media_status` 与 `media_history` 只列出能核实版本的结果。旧记录缺少文件版本时仍保留已保存数量，按 `check_files` 提示查看项目素材，请勿据此重复生成。
- `media_cancel_task` 返回 `pending` 表示取消尚未确认。保留原 `task_id`，到期后用 `media_get_task` 查询，任务仍可能完成。工作流回执只能用原计划调用 `media_run_workflow` 恢复，建议设置 `recover_only:true`。普通任务确认取消后返回 `cancelled`。轮询明确失败时返回 `provider_failed`，请核对服务商记录与账单。
- 控制台的“任务与用量”按状态或“仅工作流”筛选，每页显示 10 条回执。按每条回执标注的工具恢复，注意到期时间。
- 可独立运行 `node dist/cli.js worker --root "绝对项目路径"`，按 Ctrl+C 停止。加 `--once` 仅处理本轮已到查询时间的任务，等待本轮处理结束后退出。进程只查询和下载已有任务，不提交生成、不取消。关闭 MCP 客户端后需保持该进程运行。重启时使用相同配置、项目和回执凭据。
- 后台进程启动时读取根级 `max_concurrency`（默认 4）。同一轮中优先处理即将过期的回执，慢请求仍在执行时，空闲位置可处理其他任务。需要串行处理时设为 1，修改后重启后台进程。
- 可在“系统设置 → 通用设置”调整预算，或在“高级 JSON”根级加入 `"budget":{"per_request_usd":0.1,"daily_usd":2,"monthly_usd":20,"max_count":2,"max_duration_seconds":10}`，各项可单独省略。时长限制适用于视频、音效和音乐，模板无法传递时长时拒绝。语音合成不预测朗读时长。接口内 `"max_concurrency":2` 限制同时进行的生成 POST，超出返回 `profile_busy`，已提交的远端排队任务单独管理。
- 金额上限按配置文件跨项目共享，按 UTC 自然日和月累计。价格按每次提交的 `cost_usd` 估算，向上取整到百万分之一美元。启用金额限制后，未知价格返回 `price_unknown`，超额返回 `budget_exceeded`。预检只读，实际提交原子预留。尝试发送后即计入估算，超时、失败或取消不会自动退款。仅记录启用金额限额期间的请求，独立于 `history_days`，超过 32 天在后续清理时移除。`media_status` 与 `media_usage` 可查看用量，`media_usage` 还会返回按接口汇总和最近 7 个 UTC 自然日的 `daily` 用量，实际费用以服务商账单为准。
- 控制台“复制接口”从已保存配置创建新草稿。`node dist/cli.js export-profile --profile mengma --write ./copy.json` 仅导出单个接口，排除环境变量绑定和系统凭据。自定义模板中的固定内容、地址和非认证头仍需自行核对。可用 `init --from ./copy.json` 初始化新配置，不会覆盖已有文件。

## 让 AI 连续生成和复用图片

例如，让 AI 先生成产品图，再用它生成视频。先将以下参数传给 `media_plan_workflow`。多项目时在顶层补充 `project_dir`。需要先配置文生图和图生视频模型。

```text
{"workflow_id":"product-demo-001","steps":[
  {"tool":"media_generate_image","arguments":{"prompt":"窗边的白色茶杯"}},
  {"tool":"media_generate_video","image_from":1,"arguments":{"prompt":"镜头缓慢靠近茶杯"}}
]}
```

1. 每个工作流使用唯一 ID（8–128 位字母、数字、下划线或短横线）。可安排 1–10 个生成步骤，每步一个结果。`image_from` 从 1 开始，只能引用前面的图片。独立批量生成时省略它。步骤内不传 `project_dir`、`image`、`images`、`wait`、`preview` 或 `request_id`。
2. 核对模型、`estimated_usd`、`unpriced_steps` 和 `cross_profile_steps`。估价为空表示有未知价格。计划不会预留额度，执行时每步重新核算。获准后给原参数补上返回的 `plan_id` 调用 `media_run_workflow`。跨接口传图还需明确授权并设置 `allow_cross_profile: true`。
3. 遇到 `pending` 按 `poll_after_seconds` 等待。`media_list_tasks` 的 `resume_with` 标明恢复工具。后台进程和普通恢复工具会跳过工作流回执。**普通恢复可能继续提交后续收费步骤**。只想取回已有结果时，请按下表操作。
4. `uncertain` 或 `check_provider_history` 表示应核对已保存文件和服务商记录，禁止换 ID 自动重发。失败、取消或过期的远端任务不会重新提交。配置或步骤内容变动会阻止沿用原计划，上传前也会检查前序图片内容。
5. 请保留原始参数。配置旁的 SQLite 长期保存工作流检查点，包括摘要、回执 ID、素材 ID 和相对路径，不保存步骤提示词或密钥。它独立于历史记录清理，删除数据库会丢失恢复和防重信息。

| 目的 | 调用方式 | 如何判断结果 |
| --- | --- | --- |
| 检查进度和剩余费用 | 用原始参数再次调用 `media_plan_workflow` | `completed_steps` 是已完成步数。`remaining_steps` 和 `remaining_estimated_usd` 只统计尚未提交的步骤，价格未知时为 `null`。查看 `blocked_step` 定位受阻步骤。 |
| 只取回当前结果 | 用原始参数和 `plan_id` 调用 `media_run_workflow`，另加 `"recover_only":true` | 只查询和下载，不上传、不提交。仍在排队返回 `pending`，取回后还有步骤返回 `paused` 和 `next_step`，全部完成返回 `completed`。重复调用不会执行下一步。 |
| 继续执行 | 复核剩余步骤和费用，获准后移除 `recover_only` 再执行原计划 | 从未完成步骤继续。涉及跨接口传图仍需明确授权。 |

例如，第一步图片已提交，第二步视频尚未生成。即使其他任务用完当日额度，仍可只取回图片。恢复执行前会检查剩余步骤，每次提交时也会核对剩余总估价能否满足日、月限额。每次只预留当前步骤的估价。其他任务仍可使用余额，因此工作流可能中途暂停。

“系统设置 → 高级 JSON”中的“预览预设更新”仅为同名、同地址的接口补充缺失配置。请检查高级 JSON，确认并保存后生效。自定义模板中已有的字段保持原样。
