# Media API MCP · TypeScript

[English](README.en.md) · [从 Python 迁移](docs/migration.md) · [配置与扩展](docs/providers.md) · [JSON Schema](docs/config.schema.json) · [多媒体配置](examples/multimedia.json)

让 Agent 通过一个本地 MCP 服务使用你选择的媒体 API。支持文生图、图生图、图片编辑、文生视频、图生视频、语音、音效及原创音乐。每个操作都能指定不同的接口和模型。原始文件保存在调用项目中。

默认使用 stdio，客户端按需启动。可选的本机 HTTP 服务与中文管理控制台分别启动。无需运行 Python、Redis 或外部数据库。**没有内置 API 密钥。生成和上传可能收费，正式使用前请确认服务商、数据范围和计费。**

## 快速开始

在此仓库目录执行。需要 Node.js 24.2.0 及以上版本，建议使用 Node 24 的维护版本。Windows PowerShell 若限制执行 `npm.ps1`，可把下文 `npm` 写成 `npm.cmd`。

```shell
npm ci
npm run build
node dist/cli.js self-test
```

自检在临时目录启动一个本地模拟 API 和两个独立的 MCP 进程，检查 12 个工具、工作区隔离和重启恢复。它用恢复后的图片完成一次图生图，验证结果另存、原图不变，整个过程只发出两次模拟提交和一次查询。无需配置供应商或提供密钥。成功时看到 `PASS`。

如果拿到的是本地 npm 安装包，可以在独立的固定目录中运行 `npm install ./media-api-mcp-ts-0.2.0.tgz`，然后用 `node node_modules/media-api-mcp-ts/dist/cli.js self-test` 验证。下文所有 `node dist/cli.js` 命令相应替换为 `node node_modules/media-api-mcp-ts/dist/cli.js`。安装包包含编译后的服务和控制台，安装依赖时需要 npm 可用。

### 用表单添加 API

在终端运行 `node dist/cli.js console --root "D:/Projects/MyGame"`，把路径替换为已存在的媒体项目目录。打开程序打印的完整私有链接，选择 **接口配置 → 表单配置**。首次使用就会显示添加表单，无需执行 `init`。

1. 选择“自定义 · OpenAI 兼容”或服务商预设，确认接口名称和 API 基础地址。例如文生图地址为 `https://api.example.com/v1/images/generations` 时，基础地址填 `https://api.example.com/v1`，文生图路径填 `images/generations`。在“请求预览”中核对最终地址。
2. 选择 Bearer、自定义请求头或无需认证。使用“系统凭据库”时，只在 **API Key** 密码框内输入密钥本身，不加 `Bearer` 前缀。使用“环境变量”时只填写变量名。切换到环境变量或修改环境变量后，确保控制台和 MCP 客户端进程都能读取它。
3. 点击 **获取模型**，在列表里搜索模型 ID，选择要填入的位置，或手动填写。控制台按需请求基础地址下的 `GET /models`，例如 `GET /v1/models`。查询不会提交生成任务、保存草稿或写入密钥。可直接用新输入的 API Key 查询。使用新的环境变量绑定时请先保存接口。服务商未提供模型列表时仍可手填。
4. 勾选服务商支持的能力。能力专用模型优先于默认模型。点模型栏右侧的下拉按钮可从本次列表中选用，展开“请求与结果设置”可多选“其他模型 ID”。仅保存选中的模型，服务商返回的全部模型不会自动开放给 Agent。视频、音频等接口路径需按提供方文档核对。“媒体默认值与超时”可以设置尺寸、时长、音色等。需要自定义嵌套请求体或特殊参数时使用“高级 JSON”。
5. 点击“保存接口”。凭据就绪只表示本机能读取凭据或无需认证。保存不会向服务商发请求，也不验证远端权限。下次 MCP 调用会读取新配置。接入多个服务商后，在“默认路由”中指定每项能力的首选接口。

密码框留空会保留同名同地址的系统凭据。改名、换基础地址后请重新配置凭据。删除接口时会保留系统凭据，如需清理请使用系统凭据管理器。删除最后一个接口时，当前配置会移到 `config.json.bak`。配置会影响所有使用该文件的工作区。

### 用参考图生成新图片

日常使用时，Agent 通过 MCP 直接传入已授权的项目图片。以下手动测试可跳过。

1. 打开 **接口配置 → 表单配置**，编辑支持参考图的接口，在“媒体能力”中勾选 **图生图**。已有配置需要手动开启。核对图生图请求路径、模型、参考图格式和数量上限，再点“保存接口”。仅在服务商接受 0 到 1 的 `strength` 参数时启用重绘强度。[请求格式和字段说明](docs/providers.md#图生图的参考图格式)列出了常见配置。
2. 打开 **接口配置 → 测试接口**，将测试能力设为 **图生图**，选择接口与模型。拖入本机 PNG、JPEG 或 WebP，或从 **项目素材** 预览图片后点“用于接口测试”。最多 4 张，合计不超过 24 MiB。用缩略图上的箭头调整顺序。选择、预览和调整顺序都只在本机进行。
3. 输入提示词，例如“保留第一张的构图，把天空换成第二张的晚霞”。按模型能力调整输出尺寸、生成数量和其他参数。点 **检查并测试** 后核对发送地址、图片顺序、提示词和参数。只有点 **确认发送测试** 才会向服务商发送原图及其元数据，可能产生费用。
4. 结果另存到项目图片目录。选“用这张图替换参考图”继续修改，原图保留，每轮都需重新确认。若请求中断，先查 **任务与用量** 和服务商记录，避免重复付费。

Agent 先用 `media_list_models` 查询 `{"capability":"image_to_image"}`，再给 `media_generate_image` 传入项目相对路径。`image` 和 `images` 二选一。以下两行是独立的调用示例，第二行假设使用[多媒体示例](examples/multimedia.json)中的参数定义。

```jsonl
{"prompt":"保留建筑轮廓，改成雨后的傍晚","image":"art/city.png"}
{"profile":"image_studio","prompt":"保留第一张的构图，参考第二张的色调","images":["art/city.png","art/light.webp"],"params":{"strength":0.65},"n":1}
```

`max_input_images` 限制参考图数，`max_count` 限制生成数量。省略参考图时使用文生图。`media_edit_image` 仍使用独立的图片编辑配置。只有服务商声明支持相应能力时才开启它，获取模型列表不会验证模型是否支持参考图。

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

- **能力总览**可按图片、视频和音频筛选，查看模型、凭据和任务方式。
- **接口配置**默认进入表单，可切换到高级 JSON。后者可导入已有配置、合并预设和载入占位示例，禁止写入密钥。已有配置的上一版保留在同目录的 `config.json.bak`。检测到外部修改时会保留草稿。
- **接口配置 → 测试接口**可测试已保存的图片、视频、语音、音效和音乐能力。只有图生图、图片编辑和图生视频需要参考图。确认后会发送真实请求，可能产生费用，结果写入项目。私有链接末尾加 `/test` 直接打开测试页，旧的 `/studio` 仍可用。
- **任务与用量**展示当前项目的恢复码、提交次数和可选费用估计。**项目素材**列出最近 120 项符合本服务命名规则的文件，可在本地预览不超过 24 MiB 的图片和不超过 96 MiB 的音视频。图片使用缩略图，音视频播放能力取决于浏览器。

任务取消和恢复由 Agent 工具执行。表单中的密钥只经受保护的本机接口写入系统凭据库，服务不会向浏览器返回已保存的密钥。

## 12 个 MCP 工具

| 工具 | 主要输入 | 行为 |
| --- | --- | --- |
| `media_status` | `project_dir` | 本地检查配置、输出目录与恢复码 |
| `media_list_models` | 可选 `profile`、`capability` | 离线列出配置的模型、参数、限制、异步和取消能力 |
| `media_generate_image` | `prompt`，可选 `image` 或 `images`、`size`、`n`、`preview` | 带参考图走图生图，省略时走文生图 |
| `media_edit_image` | `prompt`、`images` | 上传 1 至 4 张项目内图片，具体数量依接口而定 |
| `media_generate_video` | `prompt`，可选 `image`、`duration`、`size`、`fps` | 无图用文生视频，有图用图生视频 |
| `media_generate_speech` | `text`，可选 `voice`、`speed` | 合成语音 |
| `media_generate_audio` | `prompt`，可选 `duration` | 生成音效或其他音频 |
| `media_generate_music` | `prompt`，可选 `duration` | 按描述生成原创音乐 |
| `media_get_task` | `task_id` | 默认查询一次，就绪时下载结果 |
| `media_recover` | `receipt` | 继续查询或下载已有任务，默认等待，只有 GET |
| `media_cancel_task` | `task_id` | 仅在接口配置了取消操作且用户已授权时使用，不保证退款 |
| `media_history` | 可选 `limit`，默认 20，最多 100 | 本项目提交记录及估计费用 |

生成工具通用参数有 `project_dir`、`profile`（别名 `provider`）、`model`、`params` 和 `wait`。`params` 仅接受本地配置声明的字段。时间单位为秒，尺寸使用 `宽x高`。模型和能力目录来自本地配置，不访问服务商的计费或模型列表接口。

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

图像默认等待任务，异步视频、音频默认先返回 `pending` 和本地 `task_id`。等候 `poll_after_seconds` 指示的时间，再用 `media_get_task` 查询同一项目的任务。`wait:false` 不会把同步接口变成异步接口。没有后台自动轮询，断开客户端后可通过任务码继续。

所有生成结果同时包含可读文本和 `structuredContent`。`files` 是本次新保存文件的绝对路径，`media` 含文件大小和媒体类型。`events` 提供阶段耗时，`submitted` 表示是否尝试提交，`warnings`、`errors` 和 `receipts` 分别表示警告、错误和可恢复记录。图片默认返回最长边不超过 896 像素的 JPEG 预览。禁用 `preview` 不影响原图。

## 文件、隐私和恢复

1. **项目范围**。用 `project_dir` 指定项目根目录，客户端声明了 MCP roots 时路径必须在其中。只有一个根时可省略，多根须指定。没有 roots 时尝试从工作目录向上寻找项目标志，找不到会拒绝提交。不能把安装目录、配置目录、主目录或磁盘根当作输出项目。
2. **本地文件**。默认写入项目的 `art_source/images`、`art_source/videos` 和 `art_source/audio`。使用唯一文件名，先验证再发布，需本地文件系统支持硬链接。MCP 输入必须是项目内的相对路径。控制台还可通过文件选择器上传本机图片，服务不另存输入副本。上传原始字节包括潜在元数据，文件名使用匿名编号。只上传用户允许的文件。
3. **限制**。静态 PNG、JPEG、WebP，每张最多 16,777,216 像素，每次输入合计和单张输出上限为 24 MiB。视频支持 MP4、MOV、WebM，默认上限 1024 MiB。音频支持 WAV、MP3、AAC、M4A、FLAC、Ogg、WebM，默认上限 256 MiB。音视频执行容器特征检查，不做完整解码和转码。JSON 响应上限为 96 MiB，大文件优先采用 URL 或二进制流。
4. **传输**。默认不重试生成 POST，也不自动切换服务商。第三方素材下载只接受公网 HTTPS 标准端口，最多三次重定向，不附带 API 密钥或 Cookie。连接中断时可在单次调用内通过 Range 续传并核对重叠字节。若服务商忽略 Range 则重新下载。重新连接后下载从头开始。
5. **恢复**。轮询 ID 和下载地址取得后会尝试保存受保护的恢复记录。默认有效期图片 1 小时，音视频 24 小时，链接可能提前失效。Windows 使用 DPAPI，其他平台使用系统凭据库。无凭据库的主机可以由秘密管理器提供固定的 `MEDIA_API_TASK_KEY`，格式为 32 个随机字节的标准 Base64。服务进程重启后仍需同一密钥。若记录无法保存，工具会发出警告，异步请求将尽量在调用内等待。
6. **批量任务**。同批最多并行下载两个文件，先处理内联结果，按服务商原顺序返回。内联无效时可用对应 URL。返回数量过多会拒绝整批，部分成功时 `isError` 仍为真。请先看 `files` 和 `receipts`，用每个恢复码分别调用 `media_recover`。同一个码不能并发使用。恢复依赖稳定的数组位置，已完成位置会被跳过。不要为补齐缺失结果自动重发生成。
7. **记录与计费**。SQLite 存放在配置文件旁，按配置路径和项目隔离。用量历史默认保留 30 天，不保存提示词和密钥。`cost_usd` 是每次提交尝试的固定估计值，未配置时未知。失败或取消也可能计费，以服务商账单为准。未收到任务号、URL 或完整 Base64 时可能无法恢复，先检查服务商记录。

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
| 配置保存冲突 | 保留草稿，刷新后合并外部修改。若程序异常退出，确认所有写入进程已停止后检查同目录的 `.lock` 文件 |
| 下载被拒绝 | 必须使用公网 HTTPS 链接，或改用 Base64、二进制响应、固定同源 `content_path` |

```shell
npm run check
npm run schema
npm run test:ui
npm run test:package
npm pack
```

`check` 包含前后端类型检查、Biome、构建、覆盖率测试及真实 stdio 离线自检。`test:ui` 使用本机 Chromium、Edge 或 Chrome，可通过 `MEDIA_TEST_BROWSER` 指定路径。`test:package` 在临时目录安装本地包并检查 CLI、示例、静态资源和 MCP。`npm pack` 生成本地安装包。更新时重新执行 `npm ci` 和 `npm run build`，然后重连。卸载时移除客户端注册和安装目录，再按需处理用户配置、凭据和任务记录。项目中的媒体文件独立保留。
