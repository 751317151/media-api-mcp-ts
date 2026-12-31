# 配置和扩展媒体接口

[返回首页](../README.md) · [配置 Schema](config.schema.json) · [完整示例](../examples/multimedia.json)

## 请求流程

```text
Agent → MCP 工具参数校验 → 项目目录与可写性检查
      → 选择 profile / 操作 / 模型 → 读取本地凭据 → 单次 POST
      → 同步响应或已保存的任务 + GET 轮询
      → JSON 映射或二进制流 → 校验 → 项目内原文件 + 可选缩略图
```

配置仅取自用户的配置文件。每次工具调用重新读取，已排队的调用使用入队时读取的配置。Agent 不能用参数替换 API 地址、凭据、请求头或输出目录。配置可以决定将上传内容发往哪里，导入之前请检查所有地址和所引用的环境变量。

## 1. 选择一个最小模板

下面的例子模拟一个需要提交后查询的短视频接口。替换 API 地址、模型和字段名，保存为本地 JSON，用 `node dist/cli.js init --from ./my-video.json` 导入，或合并到现有配置。示例中的域名不可用。

```json
{
  "version": 2,
  "default": "film",
  "profiles": {
    "film": {
      "base_url": "https://video.example.invalid/v1",
      "auth": {"type": "header", "header": "X-API-Key", "key_env": "MY_VIDEO_KEY"},
      "model": "studio-v1",
      "videos": {
        "duration": 5,
        "durations": [5, 10],
        "size": "1280x720",
        "sizes": ["1280x720", "720x1280"],
        "generate": {
          "path": "jobs",
          "body": {
            "engine": "{{model}}",
            "text": "{{prompt}}",
            "seconds": "{{duration}}",
            "resolution": "{{width}}:{{height}}",
            "style": "{{style}}"
          },
          "params": {
            "style": {"type": "string", "choices": ["film", "sketch"], "default": "film"}
          },
          "poll": {
            "path": "jobs/{id}",
            "id": "job.id",
            "state": "job.state",
            "progress": "job.percent",
            "ready": ["done"],
            "failed": ["failed", "cancelled"],
            "interval": 5
          },
          "result": {"url": "output.video", "base64": ""}
        }
      }
    }
  }
}
```

调用 `media_generate_video` 时可传 `{"profile":"film","prompt":"云层缓慢掠过山谷","params":{"style":"sketch"},"wait":false}`。首次提交返回本地 `task_id`。如果状态为 `pending`，等待返回的 `poll_after_seconds`，用 `media_get_task` 传入该码。就绪后服务下载 `output.video`，返回本次新增文件的绝对路径。不要把服务商原始任务号作为 `task_id`。

## 2. 模型和路由

| 能力名 | 配置位置 | 对应工具 |
| --- | --- | --- |
| `image` | `images.generate` | `media_generate_image` 不带参考图 |
| `image_to_image` | `images.from_image` | `media_generate_image` 带 `image` 或 `images` |
| `edit` | `images.edit` | `media_edit_image` |
| `video` | `videos.generate` | `media_generate_video` |
| `image_video` | `videos.from_image` | `media_generate_video` 带 `image` |
| `speech` | `audio.speech` | `media_generate_speech` |
| `audio` | `audio.generate` | `media_generate_audio` |
| `music` | `audio.music` | `media_generate_music` |

- `profiles` 存放命名配置。名称以英文字母开头，最多 48 字符，支持数字、下划线和连字符。`default` 是全局默认配置名。`defaults` 可指定各能力的默认配置，如 `{"image":"flux","video":"runway"}`。
- Agent 可以传 `profile` 或同义的 `provider`，同时传时必须一致。选择时先按能力、显式配置和模型过滤，再使用对应默认配置。没有匹配默认且只剩一个候选时选该项。没有匹配或有歧义则在提交前拒绝。缺少密钥和调用失败都不会触发自动换供应商。
- `model` 可以设在 profile 或具体操作中，操作级优先。`models` 是操作支持的额外模型白名单。模型若被写死在请求路径中，配置多个模型前先确认所有模型确实使用同一套协议。`media_list_models` 读取本地清单，`configured` 仅表示凭据检查通过。
- 表单中的“获取模型”只在点击时从控制台后端请求 `{base_url}/models`。支持 `data[].id`、`models[].name`、`model_id` 和直接返回的数组。会移除名称中的 `models/` 前缀，保留 ID 中的命名空间。仅在相同路径用 `nextPageToken` 分页，最多读取 5 页、4 MiB 和 2000 个不同模型 ID，总超时 20 秒。遇到截断会提示。列表不保证各模型支持当前操作，需按服务商说明选择。
- `max_concurrency` 限制单个服务进程同时执行的生成、查询、恢复和取消调用，默认 4，范围 1 至 32。批量标签校验最多同时处理两项，并与同一网关中的其他请求共用并发额度。每批最多两个下载同时进行。排队时可取消。任务已交给供应商后，断开连接不会替你取消上游任务。多进程的并发额度分别计算，恢复码的占用状态由 SQLite 协调。
- `history_days` 决定提交历史与素材关联的保留天数，默认 30，范围 0 至 365。通过控制台保存、恢复备份或从 WebDAV 拉取会立即应用新期限。可能清理历史时请先核对确认提示。设为 0 会关闭历史并清空使用该配置的所有项目的记录与关联，配置备份无法找回它们。直接编辑文件时，任务进程读取新设置后清理。项目文件、有效回执和预算记录保留。
- `cost_usd` 是每次提交尝试的估计值，按一次请求固定记账，恢复不会新增计费记录。按时长、图片数量、分辨率动态变化的费用请核对服务商账单。

### 同一操作的模型差异

在控制台的“接口配置”中选中已保存的接口，打开“接口 JSON”，在操作内添加 `model_settings` 数组。参见[完整示例](../examples/model-settings.json)，其中的域名、价格和模型仅作演示。每个 `model` 必须在该操作的默认模型和 `models` 白名单内且只能出现一次。移除模型时同步移除其设置。未覆盖的字段沿用原配置。

- 图像和视频支持默认 `size` 及可选 `sizes`。图片的 `max_count` 限制生成数量，`max_input_images` 限制参考图数量，不能超出上传协议容量。`response_format` 控制图片请求格式。
- 语音的 `voice` 和 `voices` 控制默认音色和可选音色。尺寸及音色的有效默认值必须在对应列表内。自定义模板需能传递这些字段。
- `prompt_max` 限制输入长度。`cost_usd` 为每次提交的估算美元金额，`null` 表示价格未知，`0` 表示配置为免费。费用以服务商账单为准。
- `media_list_models` 的 `model` 和 `tag` 按原文精确匹配，可叠加能力和接口过滤。`default_model` 标记操作默认模型，`enabled:false` 仍可查询但禁止新生成。`configured` 只检查本地凭据，`remote_verified:null` 表示未探测远端。实际测试结果仅代表那一次请求。
- 预检和生成的 `selection_reason` 区分显式指定接口和模型（`explicit_profile_model`）、只指定接口（`explicit_profile`）、只指定模型（`explicit_model`）、能力默认（`capability_default`）、全局默认（`global_default`）和唯一匹配（`only_match`）。多个接口同名模型优先使用匹配的默认接口，仍有歧义时请指定接口。停用默认模型不会自动切换。

## 3. 认证和请求体

远端 `base_url` 使用 HTTPS。仅本机 `localhost`、`127.0.0.1`、`[::1]` 允许 HTTP。不要在地址中放入查询字符串、片段、用户名或密钥。`path` 为相对路径。可在路径中用 `{model}` 填写白名单中的模型 ID，或在语音操作用 `{voice}` 填写受限的音色 ID。路径变量使用单花括号，请求体使用双花括号。

| `auth` 内容 | 来源 |
| --- | --- |
| `{"type":"bearer"}` | 系统凭据库，自动添加 Bearer 前缀 |
| `{"type":"header","header":"X-API-Key"}` | 系统凭据库，指定请求头 |
| `{"type":"bearer","key_env":"STUDIO_KEY"}` | 环境变量，也可配合 `header` 使用 |
| `{"type":"none"}` | 不发送认证信息 |

每个操作可以单独设置 `idempotency_header`。仅当服务商文档确认接受 64 位十六进制字符串时，选择 `Idempotency-Key` 或 `X-Idempotency-Key`，不能与认证头同名。省略时关闭。Agent 提供 `request_id` 后，首次生成 POST 才发送由配置路径、项目和请求 ID 派生的摘要。轮询、下载和取消不发送该头。`media_list_models` 中的 `provider_idempotency` 表示已配置，`media_validate_request` 中同名字段表示本次生成是否会带上该头。预检不占用 ID。请勿重复使用旧 ID，服务商保留期可能与本地 7 天不同。

仅任务和结果 GET、素材下载对 HTTP 408、429、500、502、503、504、524 做有限退避。连续失败最多补试两次，基础等待 150、300 毫秒。若有 `Retry-After`，按两者较长的时间等待，超过 5 秒或无法解析时停止本次自动重试。下载取得进展时仍支持 Range 断点续传。总超时和取消信号始终有效。生成与取消请求均不自动重发，结果不明时先查回执和服务商记录。

异步提交成功时，任务号和等待截止时间一起写入回执。后续轮询或取消收到成功响应头时即记录等待时间，即使 JSON 读取中断也保留。任务未完成且服务商要求继续等待超过 5 秒时，已有回执的调用会返回 `pending` 和 `poll_after_seconds`，包括 `wait:true`。

取消接口返回 HTTP 202、空的 HTTP 200 或 `cancelling` 时保留回执。后台进程从收到取消响应时重新计算轮询间隔，并遵守已有的更长等待期限。HTTP 204、明确的 `cancelled` 或 `canceled` 状态、无状态时对应的布尔值为 true 可确认取消。请在 `poll.failed` 中列出服务商实际使用的取消状态。轮询命中其他失败状态时返回 `provider_failed` 和 `check_provider_history`。工作流只用原计划恢复，设置 `recover_only:true` 可避免执行新步骤。

收到有效的 `Retry-After` 秒数或 HTTP 日期时，服务会在等待前把截止时间写入本次查询或下载的回执。中途断开、重启或换另一个进程恢复时仍须等到该时间。普通任务失败时查看 `retry_after_seconds`，工作流和提前恢复的任务查看 `poll_after_seconds`。用 `media_list_tasks` 查看 `next_poll_at` 和 `expires`，两者均为 Unix 毫秒。等待不会延长回执有效期。

`headers` 只允许固定的 `X-Runway-Version`、`X-API-Version` 和 `Prefer`，用于非敏感协议选项。认证必须单独配置。出站 API 请求禁止重定向，素材下载独立建立连接，不携带上述头和 Cookie。

- `transport` 默认为 `json`，也支持 `multipart`。不指定 `body` 时自动发送常见字段。以图片为例，请求字段包括模型、描述、尺寸、数量和 `response_format`。选择 `omit` 可移除最后一项。
- `body` 完整定义数据，必须引用 `{{prompt}}`，语音也可以引用 `{{text}}`。只替换值，不替换字段名。单独占一个值的变量保留 JSON 类型，嵌在字符串中则转成文本。不执行脚本，也不会二次替换用户输入中的占位符。
- 图生图、图片编辑和图生视频使用 JSON 时，需要声明 `image_encoding` 或在自定义 `body` 中使用图片变量。`{{image}}` 和 `{{images}}` 分别表示第一张和全部图片的纯 Base64，`{{data_uri}}` 和 `{{data_uris}}` 包含 MIME 前缀，`{{image_mime}}` 是第一张的 MIME 类型。只有单图占位符时传多张会被拒绝。图生视频固定使用 1 张图片。
- multipart 自动附加原文件。`image_field` 默认 `auto`，单图使用 `image`，多图重复 `image[]`。指定字段名会按该名称逐个附加，勿在请求体中重复上传图片。

| 变量 | 适用范围 |
| --- | --- |
| `{{model}}`、`{{prompt}}` | 全部操作，语音的 prompt 等于文本 |
| `{{size}}`、`{{width}}`、`{{height}}` | 图片和视频，尺寸每边 64 到 4096 |
| `{{n}}`、`{{response_format}}` | 图片，每次最多 4 张，受 `images.max_count` 限制。省略格式时也要移除对应模板变量 |
| `{{duration}}`、`{{duration_ms}}` | 视频、音效和音乐，分别为秒和四舍五入后的毫秒 |
| `{{fps}}` | 配置了 `videos.fps` 的视频操作 |
| `{{text}}`、`{{voice}}`、`{{speed}}` | 语音合成 |

`params` 定义自有参数。支持 `number` 搭配 `min` 和 `max`、`string` 搭配 `choices`、`boolean`。可以给 `default`，否则工具必须传入该项。自定义模板须引用这些参数。`prompt_max` 可缩小默认 12000 字符的限制，`duration_range` 可设置以秒为单位的最小和最大时长。

`media_list_models` 的 `controls` 列出模板实际使用的尺寸、数量、时长、帧率、音色和语速等可选参数。第 2 版配置会在提交前拒绝模板不能传递的显式设置。例如不能给未引用帧率的 Runway 预设设置 `fps`。第 1 版保留原有容错行为。

### 图生图的参考图格式

编辑接口时选择“图生图 / 图片编辑”，核对服务商的路径、模型和上传协议。选择“共用接口”会同时写入 `images.from_image` 和 `images.edit`。两者协议不同时选“单独配置图片编辑接口”。原来只有一项的接口默认保留单项，也可以手动改成共用。两项完全相同的配置重新打开时合并显示。没有图生图路由时，带参考图的生成请求会在提交前停止。

下表适用于没有自定义 `body` 的接口。`image_field` 留空时表单使用下列自动字段，填写后按指定字段原样发送。

| 参考图格式 | 请求配置 | 自动字段 | 数量上限 |
| --- | --- | --- | --- |
| 文件上传 | `transport: multipart` | 单张 `image`，多张重复 `image[]` | 4 |
| 纯 Base64 | `image_encoding: base64` | `image` | 1 |
| 带 MIME 前缀的 Data URI | `image_encoding: data_uri` | `image` | 1 |
| Base64 数组 | `image_encoding: base64_array` | `images` | 4 |
| Data URI 数组 | `image_encoding: data_uri_array` | `images` | 4 |

例如，某接口接受名为 `sources` 的 Data URI 数组，最多两张参考图，允许设置 0 至 1 的重绘强度。以下示例仅用于说明字段，地址不可用。

```json
{
  "version": 2,
  "default": "studio",
  "defaults": {"image_to_image": "studio"},
  "profiles": {
    "studio": {
      "base_url": "https://images.example.invalid/v1",
      "auth": {"type": "bearer", "key_env": "STUDIO_KEY"},
      "model": "reference-model",
      "images": {
        "response_format": "omit",
        "max_count": 1,
        "from_image": {
          "path": "images/variations",
          "image_encoding": "data_uri_array",
          "image_field": "sources",
          "max_input_images": 2,
          "params": {
            "strength": {"type": "number", "min": 0, "max": 1, "default": 0.65}
          }
        }
      }
    }
  }
}
```

调用 `media_generate_image` 时可传 `{"prompt":"保留第一张的构图，参考第二张的颜色","images":["art/a.png","art/b.webp"],"params":{"strength":0.5}}`。只传一张时可用 `image`。数组协议在单图时仍发送数组。`max_input_images` 可以调低参考图上限，`images.max_count` 独立控制单次生成数量。服务会保留输入顺序，超过限制会在本地拒绝，不会截掉后面的图片。重绘强度默认关闭，服务商不接受时不要配置。

对于嵌套 JSON，使用 `body` 代替 `image_encoding`。除普通图片变量外，下列两种写法可展开多张图片。

- [Gemini 预设](../examples/gemini.json)的 `"parts":[{"text":"{{prompt}}"},"{{images:inline_data}}"]` 会为每张参考图加入一个 `inlineData` 对象，每项含各自的 `mimeType` 和 Base64 `data`。该占位符须单独占一个数组元素。
- [FLUX 预设](../examples/flux.json)的 `"input_image":"{{images:numbered}}"` 会依次写入 `input_image`、`input_image_2`、`input_image_3` 和 `input_image_4`。只生成实际使用的字段。占位符须单独作为对象字段的值，不要同时声明同名编号字段。

控制台用原图内容摘要核对选中的项目素材，用配置版本核对提交目标。素材或配置发生变化时，请重新选择并确认。异步接口也可以由 Agent 传 `wait:false`，随后用 `media_get_task` 查询同一任务，无需再次上传图片。

## 4. 返回值和任务生命周期

- `result.url` 与 `result.base64` 默认是 `data.*.url` 与 `data.*.b64_json`。路径支持点分字段名、从 0 开始的数组索引、`*` 展开数组和末端数组。空串禁用对应映射。同一位置优先处理内联值，数据无效时才尝试备用链接。两种表示必须按相同顺序和层级排列。同步接口可直接返回媒体 MIME 或 `application/octet-stream`。
- `poll.path` 必须出现一次 `{id}`，例如 `tasks/{id}` 或 `get_result?id={id}`。普通轮询仅访问配置的基础地址。`id` 指向提交响应的任务号，`state` 指向轮询响应的状态。默认成功值为 `succeeded` 和 `completed`。`ready` 与 `failed` 不得重合。其他非空状态视为等待中。`progress_scale` 为 `fraction` 时将 0 到 1 的进度转换为百分比。
- 若任务完成后还需同源认证 GET，可提供 `poll.content_path`，例如 `tasks/{id}/content`。该地址可直接返回二进制。状态接口确认完成后，原回执记录取件阶段。没有等待要求时立即下载。设置 `wait:true` 时，服务商要求的短等待（最多 5 秒）可在本次调用内完成。
- 如果状态接口确认完成但要求延后取件，且本次调用返回 `pending`，或结果接口返回 HTTP 202，则按 `Retry-After` 与 `poll.interval` 中较长的时间等待。手动恢复和后台任务在重启后也遵守该时间。提前恢复只返回剩余等待时间，保留上次实际处理时记录的耗时。到期后直接访问原结果接口，修改地址后须先恢复原配置。
- 如果轮询响应直接包含结果，无需配置 `poll.content_path`。任务状态已完成但结果不全时，仍使用原回执 GET 原任务地址补取，跳过已经处理的位置。回执在此期间不能用于取消。
- 进入取件阶段后，任务列表、请求回执和等待中的工作流可通过 `content_pending: true` 识别该阶段。生成进度和旧的轮询计划随阶段切换一起清除，服务商要求的等待时间仍有效。旧回执若只在受保护的数据中记录了取件阶段，首次成功认领时会补齐列表标记。只读查询不会解开回执或访问服务商。
- 若供应商支持任务取消，配置 `poll.cancel`，例如 `{"path":"jobs/{id}/cancel","method":"POST"}`。Agent 调用 `media_cancel_task` 或用户在控制台确认后才会发送取消请求，支持 POST 或 DELETE。已进入取件阶段的回执会拒绝取消。请先核对供应商的取消操作是否会删除成品。
- `timeout` 是每次执行时限，默认 660 秒，范围 10 到 3600。`poll.interval` 为 1 到 120 秒且必须小于超时。客户端调用上限应留有余量。`task_ttl` 为恢复记录有效秒数，可设 60 到 604800。恢复进度不会延长它。已保存任务贴合原项目、输出目录与原查询地址。部分批次恢复还会核对结果字段映射。
- `output` 配置图片目录，`outputs.video`、`outputs.audio` 分别配置视频、音频目录。均相对项目根目录，使用正斜线分段，每段 1 到 64 个英文字母、数字、下划线或连字符。`videos.max_mb` 和 `audio.max_mb` 控制单文件上限，最大分别为 8192 和 2048 MiB。

## 5. 内置示例和适配边界

以下示例来自服务商公开协议，已通过本地模拟服务测试。实际模型名、音色、额度、地区、文件大小和协议可能因账号而异。使用前请核对对应官方资料。

- [OpenAI 图片](https://developers.openai.com/api/docs/guides/image-generation/) 使用 Images API、multipart 编辑和 Base64 结果。可按账号权限修改 `model`。
- [Gemini 图片](https://ai.google.dev/gemini-api/docs/image-generation)使用 [generateContent](https://ai.google.dev/api/generate-content) 的模型路径与内联图片。示例只读取第一候选中的图像部分，尺寸由模型决定。
- [FLUX](https://docs.bfl.ai/quick_start/generating_images) 使用 `poll.routing` 的 `bfl` 模式，核对返回的 `polling_url`。仅允许与已配置接口同源，或从 BFL 的 HTTPS API 主机到其同类区域 API 主机，路径和任务号必须一致。新的区域命名或额外签名参数会被拒绝。签名素材地址可能很快过期，应及时查询并下载。
- [Runway](https://docs.dev.runwayml.com/api/) 预设使用版本头、两种常见画幅、5 秒查询间隔和小数进度。取消端点有可能删除已完成任务，示例不预置该操作。
- ElevenLabs 的[语音](https://elevenlabs.io/docs/api-reference/text-to-speech/convert)、[音效](https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert)和[音乐](https://elevenlabs.io/docs/api-reference/music/compose)分别使用音色路径、秒和毫秒，均按二进制媒体处理。音色请换成自己获准使用的 ID。

## 6. 新增适配器

1. 先在用户配置的 `profiles` 中添加接口，使用 `doctor` 和 `media_list_models` 检查。只要认证、编码、查询和响应映射能够表达，无需修改 MCP 工具。
2. 若要随项目分发新模板，在 `examples` 添加与预设同名的 JSON，并在 `src/providers/presets.ts` 登记。控制台读取同一来源。补充 `tests/providers.test.ts` 的回环服务器用例，核对请求体、认证、查询次数和输出文件。同步更新打包及控制台测试的预设清单。
3. 若协议需要专有签名、OAuth、分段上传、WebSocket、SSE 或回调，需要单独开发协议支持。可在 `src/providers` 下实现受限的请求适配，在 `src/core/config.ts` 中增加显式字段与校验，并让 `src/tasks/runner.ts` 调用。不要让工具参数直接决定远程地址，也不要把下载站点加入带凭据的连接池。
4. 如果新增媒体类型，从 `src/tools.ts` 的参数与工具说明、`src/core/config.ts` 的能力路由、`src/media/files.ts` 的实际文件检查、`src/media/delivery.ts` 的保存与恢复、控制台显示和离线测试逐项接入。最后执行 `npm run check`、`npm run schema`、`npm run test:ui` 和 `npm run test:package`。
