#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CONFIG_LIMIT,
  configPath,
  loadConfig,
  parseConfig,
  readConfigText,
  schema,
  starter,
} from './core/config.js';
import { authHeaders, setSecret } from './core/credentials.js';
import { fail, Problem, requireThat, safeError, VERSION } from './core/errors.js';
import { presetConfig, presets } from './providers/presets.js';
import { generationTools } from './tools.js';

const help = [
  `media-api-mcp-ts ${VERSION}`,
  '  serve                                  MCP over stdio (default)',
  '  worker --root PATH [--once]             Resume existing project receipts only (GET)',
  '  export-profile --profile NAME --write FILE  Export one profile without key bindings',
  '  console --root PATH [--port 0]        Local operator console with a private URL',
  '  serve-http --root PATH [--port 8787]    Loopback /mcp with MEDIA_API_HTTP_TOKEN',
  '  init [--base-url URL] [--model NAME] [--profile NAME] [--auth bearer|header|none]',
  '  init --from FILE                       Import a validated local JSON configuration',
  '  init --preset NAMES [--key-store]      Comma-separated presets, first per capability wins',
  `    ${presets.join(', ')}`,
  '  set-key [--profile NAME]                Hidden OS credential prompt',
  '  webdav status|push|pull               Sync config.json via WebDAV (System settings or MEDIA_API_WEBDAV_URL)',
  '    push [--force] | pull [--confirm-history <token>]',
  '  config-path | doctor | self-test | schema [--write FILE]',
  '  client-config [json|codex]              Print registration, no changes to clients',
].join('\n');
export function registration(client: string, envNames: string[] = []) {
  const command = process.execPath;
  const entry = fileURLToPath(
    new URL(import.meta.url.endsWith('.ts') ? '../dist/cli.js' : 'cli.js', import.meta.url),
  );
  const args = [entry, 'serve'];
  if (client === 'json') return JSON.stringify({ mcpServers: { media_api: { command, args } } }, null, 2);
  requireThat(client === 'codex', 'Use client-config codex or client-config json.');
  const lines = [
    '[mcp_servers.media_api]',
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
    'startup_timeout_sec = 60',
    'tool_timeout_sec = 720',
  ];
  if (envNames.length) lines.push(`env_vars = ${JSON.stringify([...new Set(envNames)])}`);
  for (const name of [
    ...Object.keys(generationTools),
    'media_cancel_task',
    'media_set_asset_tags',
    'media_run_workflow',
  ])
    lines.push('', `[mcp_servers.media_api.tools.${name}]`, 'approval_mode = "prompt"');
  return lines.join('\n');
}
async function question(message: string) {
  requireThat(process.stdin.isTTY, 'Use an interactive terminal or provide --base-url and --model.');
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await reader.question(`${message} > `)).trim();
  } finally {
    reader.close();
  }
}
async function secretPrompt(name: string) {
  const input = process.stdin;
  requireThat(
    input.isTTY && process.stderr.isTTY,
    'Run set-key in a private interactive terminal. Do not pipe secrets.',
  );
  const previous = input.isRaw;
  input.setRawMode(true);
  input.resume();
  process.stderr.write(`API key for ${name} (hidden) > `);
  try {
    return await new Promise<string>((resolve, reject) => {
      let text = '';
      const listen = (chunk: Buffer) => {
        for (const char of chunk.toString()) {
          if (char === '\n' || char === '\r') {
            input.off('data', listen);
            resolve(text);
            return;
          }
          if (char === '\x03' || char === '\x04') {
            input.off('data', listen);
            reject(new Error('Cancelled'));
            return;
          }
          if (char === '\b' || char === '\x7f') text = text.slice(0, -1);
          else text += char;
        }
      };
      input.on('data', listen);
    });
  } finally {
    input.setRawMode(previous);
    input.pause();
    process.stderr.write('\n');
  }
}
export async function main(argv = process.argv.slice(2)): Promise<number> {
  try {
    const { values: v, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        once: { type: 'boolean' },
        'base-url': { type: 'string' },
        model: { type: 'string' },
        profile: { type: 'string' },
        auth: { type: 'string' },
        preset: { type: 'string' },
        from: { type: 'string' },
        'key-store': { type: 'boolean' },
        write: { type: 'string' },
        root: { type: 'string' },
        port: { type: 'string' },
        force: { type: 'boolean' },
        'confirm-history': { type: 'string' },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    const [cmd = 'serve', client = 'json'] = positionals;
    if (v.help) {
      console.log(help);
      return 0;
    }
    if (v.version) {
      console.log(VERSION);
      return 0;
    }
    requireThat(
      positionals.length <= (cmd === 'client-config' || cmd === 'webdav' ? 2 : 1),
      'Unexpected arguments. See --help.',
    );
    switch (cmd) {
      case 'worker': {
        requireThat(v.root, 'Provide --root for a single dedicated project.');
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        try {
          const result = await (await import('./tasks/worker.js')).runWorker(
            v.root,
            configPath(),
            controller.signal,
            !!v.once,
          );
          console.log(JSON.stringify(result));
          if (result.failed) return 1;
        } finally {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        }
        break;
      }
      case 'export-profile': {
        requireThat(v.profile && v.write, 'Provide --profile and a new --write path.');
        const raw = JSON.parse((await readConfigText(configPath())).replace(/^\uFEFF/, ''));
        const cfg = parseConfig(raw);
        requireThat(Object.hasOwn(cfg.profiles, v.profile), 'Unknown profile.');
        const p = raw.profiles[v.profile];
        if (p.auth) delete p.auth.key_env;
        const next = { version: cfg.version, default: v.profile, profiles: { [v.profile]: p } };
        parseConfig(next);
        const text = JSON.stringify(next, null, 2);
        requireThat(Buffer.byteLength(text) + 1 <= CONFIG_LIMIT, 'Template too large.');
        await writeFile(resolve(v.write), `${text}\n`, { flag: 'wx', mode: 0o600 });
        console.log(
          'Exported one local profile. Check custom URLs, headers and template literals before sharing.',
        );
        break;
      }
      case 'serve':
        await (await import('./server.js')).serve();
        break;
      case 'console': {
        requireThat(v.root, 'Provide --root with a dedicated project directory.');
        const { url } = await (await import('./console.js')).consoleServer(v.root, Number(v.port ?? 0));
        console.log('Open this private URL in your browser. Keep it local. Press Ctrl+C to stop.');
        console.log(url);
        break;
      }
      case 'serve-http': {
        const port = Number(v.port ?? 8787);
        requireThat(port > 0 && v.root, 'Use --root with an absolute project directory.');
        await (await import('./server.js')).httpServer(v.root, port);
        console.error(`Listening on http://127.0.0.1:${port}/mcp`);
        break;
      }
      case 'webdav': {
        const path = configPath();
        if (client === 'status') {
          console.log(
            JSON.stringify(await (await import('./console-state.js')).webdavStatus(path), null, 2),
          );
        } else if (client === 'push') {
          const { source, revision, webdavPush } = await import('./console-state.js');
          const info = await webdavPush(path, revision(await source(path)), !!v.force);
          console.log('Uploaded local configuration to WebDAV.');
          console.log(JSON.stringify(info, null, 2));
        } else if (client === 'pull') {
          const { source, revision, webdavPull, HistoryConfirmation } = await import('./console-state.js');
          const info = await webdavPull(path, revision(await source(path)), v['confirm-history']).catch(
            (error) => {
              if (error instanceof Problem && error.code === 'history_cleanup_failed')
                fail(
                  'Configuration saved, but history cleanup did not finish. Check the local database and reopen the console before syncing again.',
                );
              if (error instanceof Problem && error.code === 'history_confirmation_expired')
                fail(
                  'The configuration changed. Run webdav pull again to review the history retention policy.',
                );
              if (!(error instanceof HistoryConfirmation)) throw error;
              const effect = error.days
                ? `Delete submission records, saved image prompts and asset links older than ${error.days} days`
                : 'Disable history and delete all submission records, saved image prompts and asset links';
              fail(
                `${effect} across all projects using this configuration. To confirm, repeat webdav pull --confirm-history ${error.confirmation}`,
              );
            },
          );
          console.log('Downloaded WebDAV configuration to the local file.');
          console.log(JSON.stringify(info, null, 2));
        } else fail('Use webdav status, push or pull.');
        break;
      }
      case 'config-path':
        console.log(configPath());
        break;
      case 'client-config': {
        const envNames: string[] = [];
        if (client === 'codex') {
          for (const env of ['MEDIA_API_CONFIG', 'MEDIA_API_TASK_KEY'])
            if (process.env[env]) envNames.push(env);
          if (process.env.MEDIA_API_WEBDAV_URL?.trim()) {
            for (const suffix of [
              'URL',
              'PATH',
              'USER',
              'PASSWORD',
              'AUTO_SYNC',
              'AUTO_PULL',
              'AUTO_PUSH',
              'INTERVAL_MINUTES',
            ]) {
              const name = `MEDIA_API_WEBDAV_${suffix}`;
              if (process.env[name] !== undefined) envNames.push(name);
            }
          }
          const cfg = await loadConfig().catch(() => undefined);
          if (cfg)
            for (const p of Object.values(cfg.profiles))
              if (p.auth.type !== 'none' && p.auth.key_env) envNames.push(p.auth.key_env);
        }
        console.log(registration(client, envNames));
        break;
      }
      case 'schema': {
        const text = JSON.stringify(schema(), null, 2);
        if (v.write) {
          await mkdir(dirname(v.write), { recursive: true });
          await writeFile(v.write, `${text}\n`);
        } else console.log(text);
        break;
      }
      case 'init': {
        let cfg: unknown;
        requireThat(!v['key-store'] || v.preset, 'Use --key-store with --preset.');
        if (v.preset !== undefined || v.from !== undefined) {
          requireThat(
            !(v.preset !== undefined && v.from !== undefined) &&
              [v.model, v['base-url'], v.auth, v.profile].every((x) => x === undefined),
            'Use only one initialization method.',
          );
          if (v.from !== undefined) {
            const data = await readConfigText(resolve(v.from));
            cfg = JSON.parse(data.replace(/^\uFEFF/, ''));
          } else cfg = await presetConfig(v.preset ?? '', v['key-store']);
        } else {
          const base = v['base-url'] ?? (await question('API base URL including version prefix'));
          const model = v.model ?? (await question('Model identifier'));
          cfg = starter(base, model, v.profile, v.auth);
        }
        parseConfig(cfg);
        const text = `${JSON.stringify(cfg, null, 2)}\n`;
        requireThat(Buffer.byteLength(text) <= CONFIG_LIMIT, 'Configuration exceeds 4 MiB.');
        const path = configPath();
        await mkdir(dirname(path), { mode: 0o700, recursive: true });
        try {
          await writeFile(path, text, { flag: 'wx', mode: 0o600 });
        } catch {
          fail('Could not create configuration. Existing files are never overwritten.');
        }
        console.log('Created', path);
        break;
      }
      case 'doctor': {
        const cfg = await loadConfig();
        let errors = 0;
        console.log('Local configuration only. No provider requests.');
        for (const [name, profile] of Object.entries(cfg.profiles)) {
          try {
            await authHeaders(name, profile);
            console.log(name, 'OK', name === cfg.default ? '(default)' : '');
          } catch (error) {
            console.error(name, safeError(error));
            errors++;
          }
        }
        return errors ? 1 : 0;
      }
      case 'set-key': {
        const cfg = await loadConfig();
        const name = v.profile ?? cfg.default;
        const profile = cfg.profiles[name];
        requireThat(profile && Object.hasOwn(cfg.profiles, name), 'Unknown profile.');
        requireThat(
          !profile.auth.key_env && profile.auth.type !== 'none',
          'This profile does not use the OS credential store.',
        );
        await setSecret(name, profile, await secretPrompt(name));
        console.log('Stored in OS credentials. No provider request made.');
        const path = configPath();
        const form = await (await import('./core/webdav-settings.js'))
          .webdavForm(path)
          .catch(() => undefined);
        if (form?.sync_secrets && form.auto_push) {
          const { WebDavAutoSync } = await import('./webdav-auto.js');
          const auto = new WebDavAutoSync(path);
          try {
            await auto.check('save');
            const result = auto.status?.result;
            console.log('WebDAV:', result === 'retry' ? 'not synced, check the console' : result);
          } finally {
            auto.stop();
          }
        }
        break;
      }
      case 'self-test':
        console.log(await (await import('./self-test.js')).selfTest());
        break;
      default:
        fail('Unknown command. See --help.');
    }
    return 0;
  } catch (error) {
    console.error(safeError(error));
    return 1;
  }
}
if (import.meta.main) process.exitCode = await main();
