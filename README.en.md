# Media API MCP for TypeScript

[中文说明](README.md) · [Migration](docs/migration.md) · [Provider configuration](docs/providers.md) · [JSON Schema](docs/config.schema.json)

Run one local MCP server for multiple image, video and audio providers. Choose providers per capability. The server saves originals inside the calling project, supports polling and recovery, and includes an optional local management console. You provide your own API accounts and credentials. Provider calls and uploads may incur fees.

## Install and verify

Use Node.js 24.2.0 or later. From the source checkout run the following commands. On Windows, `npm.cmd` also works in PowerShell.

```shell
npm ci
npm run build
node dist/cli.js self-test
```

The offline test starts a temporary loopback API and two independent stdio MCP processes. It verifies discovery, project switching, restart recovery and image-to-image generation from the recovered file. It checks that the new result and original have the expected bytes and that the mock received two submissions and one query. No provider keys are needed.

If you received a packaged archive, you can instead install it in a permanent folder with `npm install ./media-api-mcp-ts-0.2.0.tgz`. Use `node node_modules/media-api-mcp-ts/dist/cli.js` in place of `node dist/cli.js` in the commands below.

## Configure

Run `node dist/cli.js config-path` to see the user-specific file. The default is `~/.config/media-api-mcp-ts/config.json`. The absolute local path in `MEDIA_API_CONFIG` takes precedence. Use the same path in the CLI and MCP client. The server reloads the config on each tool call.

Choose one initialization method. Existing files are never overwritten by `init`.

### Bundled presets

```shell
node dist/cli.js init --preset openai,runway,elevenlabs --key-store
node dist/cli.js set-key --profile openai
node dist/cli.js set-key --profile runway
node dist/cli.js set-key --profile elevenlabs
node dist/cli.js doctor
```

Include only the providers you want. The first preset is the default. The first matching preset wins for each capability. `--key-store` selects your OS credential store. `set-key` requires a private interactive terminal and hides input. Credentials are bound to the profile name and base URL.

To use environment variables instead, omit `--key-store` and skip `set-key`. Provide only variable names in the configuration, never their values. Available presets include [openai](examples/openai.json) with `OPENAI_API_KEY`, [gemini](examples/gemini.json) with `GEMINI_API_KEY`, [flux](examples/flux.json) with `BFL_API_KEY`, [runway](examples/runway.json) with `RUNWAYML_API_SECRET` and [elevenlabs](examples/elevenlabs.json) with `ELEVENLABS_API_KEY`. The examples were tested against local mocks. Verify the model, voice, permissions, prices and provider requirements for your account before using them. `doctor` checks configuration and local credential availability only.

### Custom APIs

```shell
node dist/cli.js init --base-url https://api.example.com/v1 --model your-model --profile studio
node dist/cli.js set-key --profile studio
node dist/cli.js doctor
```

Replace the example address and model. The starter profile uses `images/generations` and `images/edits`. Remove unsupported operations and set `images.response_format` to `omit` for providers that reject this field. For a local API without authentication, add `--auth none` and skip `set-key`.

For advanced integrations start with [profiles.json](examples/profiles.json) or [multimedia.json](examples/multimedia.json). These examples are placeholders. Profiles support JSON, multipart uploads, raw media bytes, Base64, custom headers for authentication, typed request templates, constrained model options and asynchronous polling. Remote APIs require HTTPS. Loopback HTTP is allowed. Custom signing, OAuth flows, streaming events and multi-step file uploads require dedicated adapter code.

### Migration from the Python server

Finish pending tasks using the old server. Confirm the new config path is distinct, especially if you previously set `MEDIA_API_CONFIG`. Run `node dist/cli.js init --from /absolute/path/to/old/config.json`. This validates and copies the JSON without editing the old file. Both original version 1 examples are covered by tests. The new service uses its own OS credential namespace and task database. Re-enter any OS-stored keys. Old task receipts cannot be transferred. Existing output files remain in place.

## Register a client

```shell
node dist/cli.js client-config codex
node dist/cli.js client-config json
```

Choose the appropriate output. Merge the Codex TOML block and its child tables into `~/.codex/config.toml` or merge the `mcpServers.media_api` object into a compatible client's JSON configuration. These commands print registration data without changing your client. The generated paths are absolute. Keep the installation in place and allow the client to pass through required variables. Codex output lists configured environment variable names only. Reconnect the client after changes.

Ask the agent to run `media_status` for a real project and `media_list_models` without generating anything. If the client has multiple workspace roots, specify `project_dir`. Output defaults to `art_source/images`, `art_source/videos` and `art_source/audio` under that project. Use a dedicated project outside the installation and configuration folders.

## Tools and task handling

| Tool | Usage |
| --- | --- |
| `media_status` | Check workspace, profiles, output paths and recovery receipts locally |
| `media_list_models` | List configured models and options, optionally by profile or capability |
| `media_generate_image` | Pass `prompt` and optionally `image` or `images` for image-to-image, plus supported `size`, `n` and `preview` options |
| `media_edit_image` | Pass `prompt` and project-relative `images` |
| `media_generate_video` | Pass `prompt` and optional `image`, `duration`, `size`, `fps` |
| `media_generate_speech` | Pass `text` and optional `voice` and `speed` |
| `media_generate_audio` | Pass an audio effect `prompt` and optional duration in seconds |
| `media_generate_music` | Describe original music with `prompt` and optional duration in seconds |
| `media_get_task` | Poll a `task_id` once and save completed output |
| `media_recover` | Resume a `receipt` by GET, waiting by default |
| `media_cancel_task` | Request cancellation by `task_id` when explicitly authorized and supported |
| `media_history` | Read project submission counts and configured estimates |

Use `profile` or its alias `provider`, an allowed `model` and declared `params`. A queued image request waits by default. Queued video and audio operations default to returning a local `task_id`. Wait for `poll_after_seconds` before checking again. There is no background poller. A synchronous endpoint still waits for its response. If the server cannot persist a receipt, it warns and tries to finish the job in the same call.

Read `structuredContent.files`, `errors`, `warnings`, `receipts` and `submitted` even when a tool reports an error. Partial batches can save valid files. Recover each remaining receipt separately in the same project. Keep the original result mapping and output folder while resuming. The server never automatically repeats a generation POST or switches providers. Check provider records if a submission was interrupted before a receipt was issued.

### Image-to-image

Check `media_list_models` with `{"capability":"image_to_image"}` first. Pass one project-relative path as `image` or an ordered array as `images` to `media_generate_image`. For example, use `{"image":"art/city.png","prompt":"Keep the buildings and change the season to winter"}`. Leave both fields out for text-to-image. `max_input_images` is the reference limit. `max_count` limits new outputs. Send `params.strength` only when listed for this model.

Existing profiles must opt in by adding `images.from_image`. `images.generate` and `images.edit` keep their own routes. Use `defaults.image_to_image` to choose a preferred provider. The [multimedia example](examples/multimedia.json) shows a JSON array of data URIs and an optional strength setting. The bundled OpenAI, Gemini and FLUX image-to-image presets accept up to four references locally. Check the provider's actual model limits before use.

## Console and HTTP

```shell
node dist/cli.js console --root "/absolute/path/to/project"
```

Open the private link printed by the terminal. Keep the URL local. In the Chinese console, open **接口配置 → 表单配置** to create a custom API or start with a preset. Enter the base URL, model and authentication details, choose the supported capabilities and check the final request URL. Each operation has its own path, optional model override, result mapping and polling options. Click **保存接口** to save locally. This performs no provider request. Select **默认路由** to choose between configured providers for each capability. Use **高级 JSON** for custom body templates or advanced options.

Click **获取模型** to request `GET /models` under the current API base, such as `/v1/models`. Search the returned IDs and choose a default, an operation override or several additional IDs. Model fields also accept manual input. A typed key can be used before saving. For an environment variable, save the binding first. Fetching the list never submits a generation or saves credentials. The agent sees only models saved in the configuration.

Enable **图生图** in the profile form and verify the upload path, model, format and reference limit. Agents supply authorized paths directly over MCP. For optional manual tests of any saved capability, open **接口配置 → 测试接口** or append `/test` to the private console link. Only image-to-image, image editing and image-to-video require references. Select **图生图** to test image-to-image. Choose local files or existing images from **项目素材**. Reorder the thumbnails, enter a prompt and choose output settings. **检查并测试** opens a review of the destination, filenames in order, prompt and parameters. **确认发送测试** sends the original files including metadata and can incur charges. Use a result as the next reference without overwriting earlier files. The browser sends local images to the loopback server only after confirmation. The server keeps no separate copy of the inputs.

The **API Key** password field writes to the OS credential store through the authenticated loopback service. Saved keys are never returned to the browser. A blank field preserves the key for the same profile name and base URL. Re-enter it if either changes, or select **环境变量** and enter only the variable name. Removing a profile leaves system credentials intact. The previous configuration is backed up to `config.json.bak`. Removing the final profile moves the current configuration to that backup. The console also displays pending receipts, cost estimates and previews. Close the service with Ctrl+C. The console is independent from stdio.

For stateless Streamable HTTP set a strong random `MEDIA_API_HTTP_TOKEN` of at least 32 visible ASCII characters and run `node dist/cli.js serve-http --root "/absolute/path/to/project" --port 8787`. Connect to `http://127.0.0.1:8787/mcp` using Bearer authentication. The service accepts JSON POSTs and enforces the selected workspace. Keep both local services off the public internet.

## Storage, privacy and limits

- Uploaded files may include metadata. Only upload explicitly authorized originals. The server supplies synthetic filenames. Only enter a key in the dedicated password field or the private CLI prompt. Keep secrets out of JSON and tool arguments.
- PNG, JPEG and WebP inputs are limited to four static images and 24 MiB total. A single output image must fit 24 MiB and 16,777,216 pixels. Audio and video use bounded container checks. Default limits are 256 MiB for audio and 1024 MiB for video. The JSON limit is 96 MiB. Prefer binary or public HTTPS downloads for large files.
- Downloads use separate connections without provider credentials. Requests support byte-range recovery with overlap checks during a call. A receipt restarts the download after a process restart. Output files are published using filesystem hard links.
- SQLite stores local recovery and usage records next to your config. Sensitive job references use Windows DPAPI, the system credential store, or a stable `MEDIA_API_TASK_KEY` supplied as 32 random bytes in standard Base64. Default receipt lifetimes are one hour for images and 24 hours for audio and video. Signed URLs may expire sooner.
- Usage history excludes prompts and API keys. It defaults to 30 days. Set `history_days` to zero to disable it. Optional `cost_usd` is a fixed estimate per submission attempt. Check your provider's actual billing, including charges for failed or cancelled jobs.

## Development

Run `npm run check` for types, lint, builds, coverage and stdio verification. Regenerate the schema with `npm run schema`. Run `npm run test:ui` with a local Chromium browser, optionally selected by `MEDIA_TEST_BROWSER`. Run `npm run test:package` to install a temporary production package and verify its CLI, example files, schema and web assets. `npm pack` creates a local archive without publishing.
