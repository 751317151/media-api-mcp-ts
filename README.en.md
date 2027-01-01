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

The offline test starts a temporary loopback API and two independent stdio MCP processes. It verifies discovery, project switching, restart recovery and image-to-image generation from the recovered file. It checks that the new result and original have the expected bytes and that the mock received four submissions and two queries including a workflow resumed after restart. It verifies that repeated `recover_only` calls stop before the next upload, then continues the workflow and checks the saved output. No provider keys are needed.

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

### Import a cURL example

Open **接口配置 → 表单配置 → 添加接口 → 导入 cURL** in the local console. Paste one POST example up to 32 KiB, replacing any real credentials with placeholders first. The browser parses the example locally without running commands, reading files or contacting the provider. Check the preview, choose **填入表单**, then review the draft before saving. Authentication header values, sample prompts and file names are discarded. Configure the API key or environment variable separately.

The importer recognizes JSON, multipart `-F` with `image=@example.png` or repeated `image[]=@example.png`, Bearer and common API key headers. Select the capability first for custom paths. Enable same-path multipart image-to-image only if the provider supports it. The default limit is one reference for this option. Agents supply the actual images when calling MCP. For a [sample request](README.md), see the Chinese guide.

Request templates preserve the example's supported fields. Review the output count limit, reference count, response format (`url`, `b64_json` or omitted), result mappings and any polling requirements. Unsupported options, redirects, query strings, pipelines and external request bodies are rejected. After saving, open **Profile JSON** to edit other mappings.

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

Generated and recovered files keep their absolute paths in `files` and `media[i].path`. Pass an authorized image’s `media[i].relative_path` directly as `image` for a variation or animation in the same project. It uses forward slashes on every platform.

Use [model_settings](examples/model-settings.json) in the profile JSON editor to set per-model limits, tags and prices. Filter `media_list_models` with `{"capability":"image","tag":"draft"}` and inspect `selection_reason` in `media_validate_request`. `enabled` is the local switch, `configured` is the local credential check and `remote_verified:null` means remote access is unknown. A disabled default requires an explicit alternative.

| Tool | Usage |
| --- | --- |
| `media_status` | Check workspace, profiles, output paths and recovery receipts locally |
| `media_list_models` | List configured models and options, filter by `profile`, `capability`, `model` or `tag` |
| `media_generate_image` | Pass `prompt` and optionally `image` or `images` for image-to-image, plus supported `size`, `n` and `preview` options |
| `media_edit_image` | Pass `prompt` and project-relative `images` |
| `media_generate_video` | Pass `prompt` and optional `image`, `duration`, `size`, `fps` |
| `media_generate_speech` | Pass `text` and optional `voice` and `speed` |
| `media_generate_audio` | Pass an audio effect `prompt` and optional duration in seconds |
| `media_generate_music` | Describe original music with `prompt` and optional duration in seconds |
| `media_get_task` | Poll a `task_id` once and save completed output |
| `media_recover` | Resume a `receipt` by GET, waiting by default |
| `media_cancel_task` | Request cancellation by `task_id` when explicitly authorized and supported |
| `media_plan_workflow` | Review 1–10 ordered generation steps, prices, routing and cross-profile image transfers offline. |
| `media_run_workflow` | Execute or resume an approved plan with the same inputs and `plan_id`. Use `recover_only: true` to retrieve existing work without new submissions. |
| `media_list_tasks` | List live receipts by `pending`, `download` or `in_use` with progress and Unix millisecond timestamps. Use `media_history` for finished submissions. |
| `media_set_asset_tags` | Replace local project/path tags with up to 16 non-sensitive labels of 48 characters each, or clear them with `[]`. No uploads. |
| `media_list_assets` | Page through generated outputs by UTC filename descending. Filter by `kind`, exact `tag`, inclusive UTC dates and case-insensitive filename substring `query`. Pass `next_cursor` as `cursor` until null. |
| `media_get_asset` | Inspect a local `asset_id` with optional `preview:true` for a JPEG thumbnail. WAV, FLAC, MP4, M4A and MOV may include `duration_seconds` when available |
| `media_validate_request` | Check `tool` and its generation `arguments` locally. Returns the selected profile, model, input sizes and submission estimate (null for unknown). No uploads or output writes. |
| `media_history` | Read project submission counts and configured estimates |
| `media_usage` | Read shared budget caps plus recorded daily/monthly usage and remaining estimates (UTC), with a `profiles` breakdown by profile. No workspace or provider calls |

Use `profile` or its alias `provider`, an allowed `model` and declared `params`. A queued image request waits by default. Queued video and audio operations default to returning a local `task_id`. Wait for `poll_after_seconds` before checking again. Background polling is off by default. You can [start a worker separately](#optional-worker-and-cost-limits). A synchronous endpoint still waits for its response. If the server cannot persist a receipt, it warns and tries to finish the job in the same call.

Read `structuredContent.files`, `errors`, `warnings`, `receipts` and `submitted` even when a tool reports an error. Partial batches can save valid files. Recover each remaining receipt separately in the same project. Keep the original result mapping and output folder while resuming. The server never automatically repeats a generation POST or switches providers. Check provider records if a submission was interrupted before a receipt was issued.

Use `media_list_assets` to discover matching published names in configured output folders. Image `asset_id` values work in `image` or `images` within the same workspace. IDs identify paths, so recheck files after changes. Only upload authorized images. Validate with `{"tool":"media_generate_video","arguments":{"prompt":"Pan left","image":"art/city.png"}}` via `media_validate_request`. Supply `project_dir` inside `arguments` for multiple roots. Local validation cannot guarantee write access or remote availability. Generation reads current settings and files again.

For example, call `media_list_assets` with `{"kind":"image","date_from":"2026-12-01","date_to":"2026-12-07","limit":10}`. Both bounds are optional and inclusive. Filtering uses the UTC publication date in the filename before pagination.

Keep the same filters and pass the returned `next_cursor` unchanged as `cursor`. The page size can change. Deleting a file on an earlier page, including the last file, will not skip later results. Restart on the first page to see newer files or change the project, output folders or filters. Legacy `next_offset` and `offset` remain available. The cursor takes precedence. Filename search trims surrounding whitespace and ignores case. Tags remain case-sensitive.

When video and audio share a folder, `.webm` identifies video and `.weba` identifies audio. Separate audio folders still support legacy `.webm` files. List assets again to obtain the video ID in shared folders. Reads combine existing tags from both IDs without writing. Replacing or clearing the tags updates both entries in one transaction.

### Duplicate protection

Set `request_id` on generation or edit calls to a unique ID (8–128 ASCII letters, digits, underscores or hyphens, preferably a UUID). Validation does not check or reserve the ID. Each project and config path has its own SQLite guard, retained for seven days independently of usage history. Only hashes of the scoped ID and effective inputs, a timestamp and the initial submission status are stored for this guard. A separate run record tracks stage, owner, deadline and saved count. File associations follow history retention. Requests with an ID fail closed when storage is unavailable. The raw ID stays local. For providers that explicitly support it, set an operation's `idempotency_header` to `Idempotency-Key` or `X-Idempotency-Key`. With a request ID, the initial generation POST sends a 64-character hex digest scoped to the config path, project and ID. This option is off by default. No automatic retries are made for generation or cancellation.

Task and result GETs and media downloads retry transient HTTP errors at most twice in succession. A provider wait longer than five seconds stops the automatic retry. When available, `error_field` identifies the invalid parameter, for example `images[1]` or `arguments.size` during validation.

The server saves valid `Retry-After` deadlines on receipts across disconnects and restarts. When a successful submission or poll leaves more than five seconds of provider delay on an unfinished job with a receipt, even `wait:true` returns `pending`. Wait for `poll_after_seconds` before checking again. On error check `retry_after_seconds`. If `next_poll_at` reaches or exceeds `expires`, check the provider record before attempting further work. The console's **任务与用量** page shows 10 receipts per page and supports status and workflow filters.

`content_pending: true` means generation has finished and results still need to be collected. The task list keeps `status: pending` and `kind: poll`, clears the generation percentage and disables cancellation. Wait for `poll_after_seconds` or check `next_poll_at`. The original receipt fetches the file directly when `poll.content_path` is configured. If the polling response itself returned missing or partial results, recovery sends another GET to the original job endpoint and skips results already handled. It never resubmits the job. Early recovery and locally rejected cancellation attempts leave the recorded elapsed time unchanged.

`media_list_tasks` reports `cancellable: true` only for an unclaimed polling receipt that originally supported cancellation. The output directory, polling, pickup and cancellation routes, and cancellation method must still match. The console hides the button for busy jobs, downloads, completed jobs awaiting pickup, and receipts with missing or mismatched cancellation details. Older receipts gain the capability marker when next claimed normally. The server checks the receipt and current configuration again before sending a cancellation.

`media_status` and `media_history` list only outputs whose file versions can be verified. Older records without version information retain their saved count. If you see `check_files`, inspect the project assets before submitting again.

If `media_cancel_task` returns `pending`, cancellation is unconfirmed. Check the same `task_id` with `media_get_task` after the delay. The job may still complete. Resume workflow receipts only with the original `media_run_workflow` plan, preferably with `recover_only:true`. A confirmed cancellation returns `cancelled` for standalone tasks. A poll reporting terminal failure returns `provider_failed`. Check provider history and billing before any new submission.

### Prices and direct asset provenance

The console and `media_validate_request` quote one generation POST. A model price overrides the operation default. Omit it to inherit, use `null` for unknown or `0` for an explicit zero. Check `estimated_usd` and `price_source`. With a budget, `budget.daily_remaining_usd` and `monthly_remaining_usd` report shared UTC balances or `null` for uncapped periods. Count and duration limits alone do not require a price. Validation reserves nothing. Each new submission checks the budget again. Verify actual charges with the provider.

`media_usage` and `media_list_models` skip MCP workspace discovery. `media_usage` returns per-profile totals in `profiles` and the last seven UTC days in `daily`. When a budget is configured, `media_status` includes per-profile usage in `budget.profiles`. Its top-level `profiles` still describes capabilities.

Use `media_history` to see verified outputs in each row's `assets`. The total estimate covers priced submissions only. Subtract `priced` from `total` for the unknown count. In `media_get_asset`, check `provenance.status`. A known source includes the original `history_id`, profile, model, capability and ordered direct `inputs`. External uploads are marked `external` without their paths or contents. Unverifiable references are marked `unavailable`. Old or expired records yield `unknown`. Set `history_days` to zero to disable provenance. File identity, timestamps and size are checked locally. Metadata checks cannot guarantee byte-for-byte integrity.

**After a disconnect**, call `media_status` with the original ID, for example `{"request_id":"cat-scene-001"}`. This local lookup adds `submission` with the phase, elapsed milliseconds when available, verified assets, valid receipts and next action. It never resubmits. Omit the ID for the usual status response.

If a restored tab cannot reach the console or find the request, it retries the local lookup after delays of 1, 2, 4 and 8 seconds. You can also select **查询本地状态**. These checks never replay generation or cancellation.

The console stores the latest confirmed test ID in tab session storage, scoped to the project and configuration. After a refresh, open **任务与用量**. A disconnect before dispatch stops the test. After dispatch the original console process keeps waiting and saving until completion or timeout. Keep that process running. MCP cancellation behavior is unchanged. If tab storage is blocked, the private link still opens, but the console stops before sending a test whose ID it cannot save.

On the test and task pages, **Last test** checks local status every second while processing and every five seconds while a recoverable receipt is outstanding. A background worker can finish the job even when the receipt is outside the current filter or page. A cancellation refreshes both the receipt list and the last test. Checks pause in hidden tabs, resume immediately when visible and stop at a terminal result.

Wait during `waiting`, `downloading` or `saving`. For `recoverable`, follow each receipt's `resume_with` and `next_poll_at`. For `completed`, check the project folder if history is disabled or files changed. For `uncertain` or `unknown`, verify local files and provider billing before confirming any new generation. A lost synchronous response cannot be recovered after process exit without a valid receipt.

Check `error_code` and `next_action`. A repeated ID returns `duplicate_request` or `request_id_conflict` without submitting. Check existing receipts, files and provider history, especially for `unconfirmed` status. Never retry automatically under another ID. A different database, deleted records, expired guards or omitted IDs cannot prevent duplicate billing.

### Image-to-image

Check `media_list_models` with `{"capability":"image_to_image"}` first. Pass one project-relative path as `image` or an ordered array as `images` to `media_generate_image`. For example, use `{"image":"art/city.png","prompt":"Keep the buildings and change the season to winter"}`. Leave both fields out for text-to-image. `max_input_images` is the reference limit. `max_count` limits new outputs. Send `params.strength` only when listed for this model.

Existing profiles must opt in by adding `images.from_image`. `images.generate` and `images.edit` keep their own routes. Use `defaults.image_to_image` to choose a preferred provider. The [multimedia example](examples/multimedia.json) shows a JSON array of data URIs and an optional strength setting. The bundled OpenAI, Gemini and FLUX image-to-image presets accept up to four references locally. Check the provider's actual model limits before use.

## Console and HTTP

```shell
node dist/cli.js console --root "/absolute/path/to/project"
```

Open the private link printed by the terminal. Keep the URL local. The console interface is available in Chinese and English and follows the browser language by default. Use the language button in the top bar or insert `?lang=en` or `?lang=zh` before the `#` in the private link (for example `http://127.0.0.1:1234/?lang=en#…`); the choice is stored in browser local storage. Requests from the page include an `X-Media-Locale` header so server error messages match the selected language, while MCP and CLI output stays unchanged. The theme button in the top bar cycles between system, light and dark, and the choice is also stored locally.

The steps below use the Chinese labels shown in the default console. In the English console the same controls read:

| Chinese label | English label |
| --- | --- |
| 接口配置 | Profile configuration |
| 表单配置 | Form configuration |
| 测试接口 | Interface test |
| 高级 JSON | Advanced JSON |
| 获取模型 | Fetch models |
| 保存接口 | Save profile |
| 默认路由 | Default routing |
| 检查并测试 | Check and test |
| 确认发送测试 | Confirm and send test |
| 任务与用量 | Tasks and usage |
| 项目素材 | Project assets |
| 系统设置 | System settings |
| 通用设置 | General |
| WebDAV 同步 | WebDAV sync |
| 备份与恢复 | Backup and restore |
| 接口 JSON | Profile JSON |
| 测试此接口 | Test this API |

In the console, open **接口配置 → 表单配置** to create a custom API or start with a preset. Enter the base URL, model and authentication details, choose the supported capabilities and check the final request URL. Each operation has its own path, optional model override, result mapping and polling options. Click **保存接口** to save locally. This performs no provider request. Select a saved profile and open **Profile JSON** to edit just that provider's templates. **Test this API** lists only that profile's capabilities and models. Test drafts stay separate for each profile.

Open **System settings** from the sidebar or append `/settings` to the private console link. **General** controls process concurrency, history retention, output folders and shared budgets. **Default routing** sets the global and per-capability defaults. Each page saves independently. **Advanced JSON** lets you import a whole configuration, merge presets or load an example. Keep secrets out of JSON.

Click **获取模型** to request `GET /models` under the current API base, such as `/v1/models`. Search the returned IDs and choose a default, an operation override or several additional IDs. Model fields also accept manual input. A typed key can be used before saving. For an environment variable, save the binding first. Fetching the list never submits a generation or saves credentials. The agent sees only models saved in the configuration.

Select **Image to image / edit** in the profile form. Choose **Shared endpoint** to configure both capabilities once or **Separate editing endpoint** when their protocols differ. You can also keep just one capability. The two MCP tools, test actions and default routes remain independent. Review the settings before merging different protocols and verify the upload path, model, format and reference limit. Agents supply authorized paths directly over MCP. For optional manual tests of any saved capability, open **接口配置 → 测试接口** or append `/test` to the private console link. Only image-to-image, image editing and image-to-video require references. Select **图生图** to test image-to-image. Choose local files or existing images from **项目素材**. Reorder the thumbnails, enter a prompt and choose output settings. **检查并测试** opens a review of the destination, filenames in order, prompt and parameters. **确认发送测试** sends the original files including metadata and can incur charges. Use a result as the next reference without overwriting earlier files. The browser sends local images to the loopback server only after confirmation. The server keeps no separate copy of the inputs.

The **API Key** password field writes to the OS credential store through the authenticated loopback service. Saved keys are never returned to the browser. A blank field preserves the key for the same profile name and base URL. Re-enter it if either changes, or select **环境变量** and enter only the variable name. Removing a profile leaves system credentials intact. The console asks for confirmation before discarding drafts, deleting profiles or changing base URLs.

**System settings → Backup and restore** shows the local configuration path and offers **Restore previous backup** only for a valid `config.json.bak`. Check its timestamp, size and retention period before confirming. The service checks the revisions of both files under the write lock. If either changed, it stops and keeps your draft. After a successful restore, the previous configuration becomes the new backup. Removing the last profile moves the current file to the backup. With no current file, restoring consumes that backup and creating a new configuration preserves it.

- **Tasks and usage** pages through recovery codes and submission history independently, ten rows at a time. While requests or pending tasks remain, the page refreshes the selected rows, counts, shared budget, per-profile totals and seven-day UTC trend. Polling pauses when you leave the page. Expand **Result files** to check which files still match the recorded versions. Task cancellation requires confirmation. Use the agent tools for recovery.
- **Project assets** supports filename, type and tag filters and sorting by name, size or modification time. Each page loads 120 items. For size and modification time, each console can reuse one sorted list of up to 50,000 matches for up to 30 seconds. Later pages recheck directory entries, tags and visible file metadata. Reloading the first page starts a fresh scan. **Load more** resumes from the last sort key, so deleting an earlier file does not skip later items. Reload the list to see new files sorted before that point. Refreshing clears the selection. Select up to 120 across loaded pages to apply or clear tags. Validation runs on at most two files at once, subject to the shared `max_concurrency` limit. A single transaction writes the entire batch after all checks pass. Failed validation or cancellation before the write leaves the original tags intact. Changing filters or sorting clears the selection.
- **Local previews** display image thumbnails for files up to 24 MiB and support audio and video up to 96 MiB. The browser can request byte ranges for playback and seeking. Format support depends on your browser. Each playback session uses a temporary cookie scoped to one file version. Closing the preview revokes access. Reopen the preview after 15 minutes of inactivity. The dialog also shows provenance and lets you edit local tags.

Close the service with Ctrl+C. The console runs independently of stdio.

For stateless Streamable HTTP set a strong random `MEDIA_API_HTTP_TOKEN` of at least 32 visible ASCII characters and run `node dist/cli.js serve-http --root "/absolute/path/to/project" --port 8787`. Connect to `http://127.0.0.1:8787/mcp` using Bearer authentication. The service accepts JSON POSTs and enforces the selected workspace. Keep both local services off the public internet.

## Project assets

Press `Ctrl+K` (`⌘K` on macOS) to find **Project assets**. The default masonry view preserves image proportions. You can also choose a square grid or a compact list with image thumbnails next to the checkboxes. Your browser remembers your view, blur and sidebar preferences.

With **Blur images** enabled in any view, click once to reveal just that thumbnail and again to open its details. Selecting a checkbox keeps the image blurred. Re-enabling blur or returning to the assets page hides previously revealed thumbnails again.

Click a thumbnail to inspect dimensions, format, prompt and generation details or download the original. Press `←` or `→` to browse loaded assets. Click the preview to zoom with the mouse wheel or a pinch, drag and rotate. Press `0` to fit, `1` for actual size, `R` to rotate and `Esc` to go back one level.

Each asset keeps its unsaved tag edits while you browse. Closing the preview discards those drafts. Saving tags on one asset preserves the loaded pages and checked items as long as the asset still matches your filters. Removing the tag you are filtering by reloads the list and clears the selection.

When history is enabled, new image generation and editing prompts are protected locally using the task key or the operating system's credential protection. The console checks the project, file version and retention period before displaying a prompt for copying. Older or external files and expired or unreadable records may have no prompt. WebDAV sync and MCP asset and history responses exclude these prompts.

## WebDAV configuration sync

You can keep `config.json` in a WebDAV folder and reuse it on another device. Open **System settings → WebDAV sync**. You can save a connection and pull a remote file before creating any API profiles.

1. Enter the WebDAV root URL and relative file path, for example `https://cloud.example/dav` and `work/media.json`. Supply both username and password for Basic authentication or leave both blank for anonymous access.
2. Choose **Test connection** to check the remote file without saving settings or uploading anything. A missing file does not establish write access.
3. Choose **Save WebDAV settings**. The console and CLI share the connection. The URL, path and username are stored alongside your configuration in `config.json.webdav-settings.json`. The password is stored only in the system credential store. You can reuse it by leaving the field blank when the URL, path and username are unchanged. Re-enter it after changing any of these fields.
4. Choose **Sync now**. Each check uploads local changes, pulls remote changes or skips matching versions. If both copies changed or the versions cannot be verified, choose a direction manually.

Manual uploads and pulls first check the remote file's `Last-Modified` time and show it in your local time zone. The confirmation indicates when there is no backup or the server provides no valid time. If the remote version changes during confirmation, review it again. **Remove connection** removes local connection settings and both saved passwords. Your media configuration, provider keys and remote file remain in place.

**Sync encrypted API keys** is off by default. Enable it on the device with the complete configuration. Enter a separate sync passphrase of at least 4 characters twice. Short passphrases are easier to guess. Use a long, random passphrase and keep a recovery copy in your password manager. WebDAV cannot recover a lost passphrase.

- Save to a new remote path and click **Sync now**. To replace a plain file, review both copies and confirm a forced upload. Use another path when changing the passphrase or returning to plain sync. This preserves the encrypted original.
- Update all clients. On device B, save the same connection. When the console detects the encrypted file, enter the passphrase used by device A and click **Unlock and sync**. A new device or an unchanged local copy can pull automatically. Review conflicts, unrelated copies, existing different keys and history cleanup before pulling manually. The OS credential store receives matching API keys. The local `.bak` only restores configuration.
- **Remember on this device** is selected by default for local connections. Clear it to unlock only for this console process. Environment connections always use temporary unlock. **Not now** keeps the local copy and pauses sync. Reopen **System settings → WebDAV sync** to unlock later. A wrong passphrase leaves both copies, settings and credentials unchanged.
- The entire file uses AES-256-GCM with scrypt, a fresh salt and a new nonce per upload. The encrypted file is limited to 8 MiB, the configuration to 4 MiB and the key list to 1 MiB. An incorrect passphrase or a damaged file stops the pull. Saving a passphrase and syncing API keys require the OS credential store. Only saved OS API keys for configured profiles are included. Environment values, WebDAV credentials, the sync passphrase, task keys, media and history stay local.

**Automatic sync** defaults to on. Saving a connection or starting the console or MCP server (stdio or HTTP) checks once for remote updates to pull. The console combines consecutive saves and restores into a single push check after 3 seconds. With encrypted sync, key-only changes count and `set-key` attempts one push check before exit. Idle services do not poll WebDAV. Use **Sync now** for changes from other devices or external editors. Background retries wait 15, 30 and 60 seconds before pausing for manual action.

When you open the same console in multiple tabs, saving settings, changing a connection or syncing manually tells the other tabs to read local state again. Each notification contains only the type of change. An untouched connection form updates automatically. If you have edited the connection or entered a password, copy your changes before choosing **Refresh WebDAV status** and confirming that you want to discard the draft.

| Change since the last sync | Automatic action |
| --- | --- |
| Only the remote copy changed | Back up the local file and pull. Unsaved edits remain in the form. If a draft is marked stale, copy your edits before resetting it |
| Only the local copy changed | Upload with the verified strong ETag. Stop if the remote version changes |
| Both changed | Keep both copies. Select **Resolve sync conflict**, review the changes, then pull or confirm a forced upload |
| No local file | Pull on a new device. If a `.bak` remains after removing the last profile, pull manually or restore the backup |
| No remote file | Save a change or choose **Sync now** to create it |
| Both exist without a shared record or strong ETag | Review the copies and sync manually |

Version checks use the local SHA-256 revision and remote strong ETag, so clocks can differ. Review the remote configuration and pull manually if a pull could prune history or bind an existing environment key to a new endpoint. Turn off automatic sync for manual control. Legacy one-way settings remain active until you save the new form.

If you already use environment variables or the credential store is unavailable, use the settings below. When `MEDIA_API_WEBDAV_URL` is set, the environment takes precedence as a group and the form becomes read-only. Unset it and restart the console to edit the local connection. Passwords never appear in browser responses, configuration files or sync records.

| Variable | Description |
| --- | --- |
| `MEDIA_API_WEBDAV_URL` | Remote root URL. HTTPS is required except for loopback hosts (`127.0.0.1`, `localhost`, `::1`). Username, password, query and fragment are rejected |
| `MEDIA_API_WEBDAV_USER`, `MEDIA_API_WEBDAV_PASSWORD` | Optional Basic authentication pair; set both or neither |
| `MEDIA_API_WEBDAV_PATH` | Optional remote file path, defaulting to `media-api-mcp-ts-config.json`; segments are URL-encoded and `.`/`..`/empty segments are rejected |
| `MEDIA_API_WEBDAV_AUTO_SYNC` | Unified switch. Defaults to on. Use `1` or `true` to enable and `0` or `false` to disable. Overrides the legacy switches |
| `MEDIA_API_WEBDAV_AUTO_PULL`, `MEDIA_API_WEBDAV_AUTO_PUSH` | Legacy one-way preferences. Remove `MEDIA_API_WEBDAV_INTERVAL_MINUTES` as periodic sync has been retired |

```shell
node dist/cli.js webdav status
node dist/cli.js webdav push
node dist/cli.js webdav pull
```

Each remote request times out after 15 seconds. Redirects are refused.

- **Upload** sends the saved file and keeps draft edits, including edits made during the upload. Creation uses `If-None-Match: *` and updates use `If-Match`.
- **Before overwriting an existing remote file**, check both copies. Confirm in the console or run `node dist/cli.js webdav push --force` to replace a conflicting version. Uploads verify the existing file first. Even a forced upload requires a strong ETag and cannot bypass decryption. Without a strong ETag you can still pull or upload to a new path.
- **Manual pull** replaces the local file and discards drafts after confirmation in the console. Both the console and CLI check the actual byte count, UTF-8 encoding, JSON and configuration structure first. A media configuration over 4 MiB or a validation error leaves the configuration, backup and sync record untouched. The previous configuration is saved in `config.json.bak`.
- **When a pull could clear history**, the console asks for a separate confirmation. The CLI stops and prints a confirmation token. Review the retention period, then replace `<token>` in `node dist/cli.js webdav pull --confirm-history <token>` with the printed value. The token applies to the local path and both reviewed file contents. If either changes, pull again and review the new versions. This works without an ETag. Uploading with `--force` cannot bypass the pull confirmation.
- **Sync status** compares the target URL, path, strong ETag and local revision against `config.json.webdav.json`. Both versions must match. If the transfer succeeds but saving the record or refreshing status fails, check both copies before trying again.

## Storage, privacy and limits

- Uploaded files may include metadata. Only upload explicitly authorized originals. The server supplies synthetic filenames. Only enter a key in the dedicated password field or the private CLI prompt. Keep secrets out of JSON and tool arguments.
- PNG, JPEG and WebP inputs are limited to four static images and 24 MiB total. A single output image must fit 24 MiB and 16,777,216 pixels. Audio and video use bounded container checks. Default limits are 256 MiB for audio and 1024 MiB for video. The JSON limit is 96 MiB. Prefer binary or public HTTPS downloads for large files.
- Downloads use separate connections without provider credentials. Requests support byte-range recovery with overlap checks during a call. A receipt restarts the download after a process restart. Output files are published using filesystem hard links.
- SQLite stores local recovery and usage records next to your config. Sensitive job references use Windows DPAPI, the system credential store, or a stable `MEDIA_API_TASK_KEY` supplied as 32 random bytes in standard Base64. Default receipt lifetimes are one hour for images and 24 hours for audio and video. Signed URLs may expire sooner.
- Usage history excludes API keys. It defaults to 30 days. Separately protected image prompts expire with the corresponding history. Set `history_days` to zero to disable history and clear these prompts. Optional `cost_usd` is a fixed estimate per submission attempt. Check your provider's actual billing, including charges for failed or cancelled jobs.
- **Shorter retention permanently deletes records.** Check the retention period before confirming a save, backup restore or WebDAV pull. Omitting `history_days` restores the 30-day default. Old records can still exist after the last profile is removed. The new limit applies to submission history and asset links across all projects using the configuration. Setting it to zero disables history and clears all such records immediately. A configuration backup cannot recover them.
- In-flight tasks cannot restore cleared records after you re-enable history. Project files, duplicate guards, budget accounting and valid receipts remain available. Direct edits to the file take effect when a task reads the new retention setting, without a confirmation dialog.
- If the console reports that the configuration was saved but cleanup did not finish, check the local database and refresh the console. It retries cleanup under the saved policy. You can leave the saved file in place without repeating the save or pull.

## Development

Run `npm run check` for types, lint, builds, schema consistency, coverage and stdio verification. Regenerate the schema with `npm run schema`. Run `npm run test:ui` with a local Chromium browser, optionally selected by `MEDIA_TEST_BROWSER`. Run `npm run test:package` to install a temporary production package and verify its CLI, example files, schema and web assets. `npm pack` creates a local archive without publishing.

Run `npm run bench:local` to compare gallery pagination and MCP tag reads across 2,400 assets. It also measures worker scans, MCP pagination and `in_use` queries with 0 or 5 claimed receipts out of 10,000. The benchmark uses temporary local data, checks that both paths return identical results during warmup, then alternates their order and reports the median of nine runs per path.

The **Verify MCP** workflow runs `check`, `test:package` and `test:ui` on Ubuntu, Windows and macOS. If macOS capacity is limited, use **Actions → Verify MCP → Run workflow** and change `macos_runner` from `macos-latest` to `macos-15` or `macos-26-intel`. The manual run still tests all three platforms.

### Optional worker and cost limits

Run `node dist/cli.js worker --root "/absolute/project"` separately to poll and download existing receipts after the MCP client exits. Add `--once` for one pass over due tasks. Stop with Ctrl+C. Reuse the same config and receipt credentials. The worker never submits or cancels jobs.

The worker reads the root `max_concurrency` at startup (default 4). It processes due receipts in order of expiry and uses spare capacity to handle new jobs while a slow request is still open. Set it to 1 for serial processing and restart the worker after changing the limit. A single pass waits for all jobs selected in that pass to finish their attempt.

Optional root setting `"budget":{"per_request_usd":0.1,"daily_usd":2,"monthly_usd":20,"max_count":2,"max_duration_seconds":10}`. Amounts use estimated cost per POST rounded up to microdollars. Monetary caps reject missing prices. Reservations count attempted submissions even after errors or cancellation, across all projects sharing the configuration. UTC day and month totals only cover periods when monetary limits were enabled. The ledger is independent of history and cleaned after 32 days. Check `media_status` for estimates and your provider for actual billing. Duration controls apply to video, sound effects and music. Profile-level `max_concurrency` caps simultaneous generation POSTs. Excess requests return `profile_busy`.

The [Mengma preset](examples/mengma.json) uses `MENGMA_API_KEY` and a shared JSON/multipart endpoint. Only tested on loopback. Use `node dist/cli.js export-profile --profile mengma --write ./copy.json` to copy one profile without credential bindings. Inspect custom template literals, URLs and headers before sharing. Use `init --from ./copy.json` for a fresh configuration.

### Ordered workflows

Pass `{"workflow_id":"product-demo-001","steps":[{"tool":"media_generate_image","arguments":{"prompt":"A white cup"}},{"tool":"media_generate_video","image_from":1,"arguments":{"prompt":"Move closer"}}]}` to `media_plan_workflow` with image and image-to-video profiles configured. Use a unique ID of 8–128 letters, digits, underscores or hyphens. Supply `project_dir` at the top level where required. Steps produce one output each. Only earlier images may be referenced by one-based `image_from`. Omit it for independent steps. Omit `image`, `images`, `project_dir`, `wait`, `preview` and `request_id` inside steps.

Review models, `estimated_usd`, `unpriced_steps` and `cross_profile_steps`. A null estimate means unknown prices. Planning reserves no funds. Each submission checks limits again. Once approved, pass the same inputs plus `plan_id` to `media_run_workflow`. Set `allow_cross_profile: true` only with explicit permission to share images between profiles.

On `pending` wait for `poll_after_seconds`. Follow `resume_with` in task listings. The worker and ordinary recovery tools leave workflow receipts alone. **Normal recovery can submit later paid steps.**

| Goal | How to proceed |
| --- | --- |
| Review progress and costs | Repeat `media_plan_workflow` with the original inputs. Check `completed_steps` and `blocked_step`. Only unsubmitted steps count toward `remaining_steps` and `remaining_estimated_usd`. An unknown remaining price yields `null`. |
| Retrieve the current result only | Add `"recover_only":true` to the original `media_run_workflow` arguments including `plan_id`. This never uploads or submits. It returns `pending` while waiting, `paused` with `next_step` before new work, or `completed` after the last step. Repeating it is safe. |
| Continue generation | Review the remaining costs and obtain approval, then remove `recover_only` and run the same plan. Cross-profile transfers still require explicit permission. |

You can retrieve an existing result even if another task has exhausted the budget. The service checks all remaining steps before resuming generation. Each submission checks the remaining estimate against shared daily and monthly caps and reserves only its own cost. Other clients can still spend the balance between steps.

Check files and provider records on `uncertain` or `check_provider_history`. Never switch IDs for automatic retries. Failed, cancelled or expired remote tasks are not resubmitted. Changed plans and replaced source images block reuse.

Keep the original arguments. SQLite checkpoints persist independently of history retention and contain hashes, receipt IDs, asset IDs and relative paths, excluding prompts and credentials. Removing the database loses recovery and duplicate protection.

The console can preview missing fields from a matching preset with the same name and base URL. Review the advanced JSON and save explicitly to apply changes.
