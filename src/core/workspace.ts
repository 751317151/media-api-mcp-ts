import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPath } from './config.js';
import { fail, Problem, requireThat } from './errors.js';

const markers = [
  '.git',
  '.hg',
  'project.godot',
  'pyproject.toml',
  'package.json',
  'Cargo.toml',
  'go.mod',
  'AGENTS.md',
  'CMakeLists.txt',
  'pom.xml',
  'composer.json',
  'deno.json',
  'Assets/Scenes',
];
const install = resolve(import.meta.dirname, '../..');
export function inside(base: string, test: string) {
  const r = relative(base, test);
  return !isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`);
}
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
export interface Context {
  config?: string;
  roots?: string[];
  cwd?: string;
  signal?: AbortSignal;
}
async function directory(raw: string, config: string) {
  requireThat(
    isAbsolute(raw) &&
      !/^[/\\]{2}/.test(raw) &&
      !raw.includes('\0') &&
      (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(raw)),
    'project_dir must be an absolute local path.',
  );
  try {
    const p = await realpath(raw);
    const configFolder = await realpath(dirname(config)).catch(() => dirname(config));
    requireThat(
      (await lstat(p)).isDirectory() &&
        p !== parse(p).root &&
        relative(homedir(), p) !== '' &&
        !inside(configFolder, p) &&
        !inside(install, p) &&
        !/^[/\\]{2}/.test(p),
      'Choose a dedicated project outside the installation, config and home folders.',
    );
    return p;
  } catch (e) {
    if (e instanceof Problem) throw e;
    fail('Project directory unavailable.');
  }
}
export async function workspace(project: string | undefined, ctx: Context) {
  const config = ctx.config ?? configPath();
  const roots = new Set<string>();
  for (const uri of ctx.roots ?? []) {
    try {
      const url = new URL(uri);
      if (url.protocol !== 'file:' || (url.host && url.host !== 'localhost')) continue;
      roots.add(await directory(fileURLToPath(url), config));
    } catch {
      /* A client may advertise non-local or unavailable roots. */
    }
  }
  requireThat(!ctx.roots?.length || roots.size, 'No usable local MCP roots.');
  if (project) {
    const p = await directory(project, config);
    requireThat(
      !roots.size || [...roots].some((root) => inside(root, p)),
      'Project outside client workspace.',
    );
    return p;
  }
  requireThat(roots.size < 2, 'Multiple workspace roots. Set project_dir explicitly.');
  for (const p of roots) return p;
  let cwd = resolve(ctx.cwd ?? process.cwd());
  while (dirname(cwd) !== cwd) {
    if (markers.some((m) => existsSync(join(cwd, m)))) return directory(cwd, config);
    cwd = dirname(cwd);
  }
  fail('No project detected. Pass the absolute project_dir.');
}
async function assertFolder(path: string) {
  const stat = await lstat(path);
  requireThat(
    stat.isDirectory() && !stat.isSymbolicLink() && relative(path, await realpath(path)) === '',
    'Output folder changed or contains links.',
  );
}
export async function outputFolder(root: string, sub: string, create: boolean) {
  let out = root;
  try {
    for (const item of sub.split('/')) {
      requireThat(/^[A-Za-z0-9_-]{1,64}$/.test(item) && !reserved.test(item), 'Invalid output path.');
      out = join(out, item);
      if (create) {
        await mkdir(out, { mode: 0o700 }).catch((e) => {
          if (e.code !== 'EEXIST') throw e;
        });
      }
      try {
        await assertFolder(out);
      } catch (e) {
        if (create || (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    if (create) {
      const probe = await temporary(out);
      const alias = `${probe}.link`;
      try {
        // Verify that this filesystem can also publish atomically before a billable request.
        await link(probe, alias);
        await unlink(alias);
      } finally {
        await discard(probe);
      }
    }
    return out;
  } catch {
    fail('Output folder unavailable. Check permissions, symlinks and hard link support.');
  }
}
export async function inputPath(root: string, file: string) {
  const pieces = file.split(/[/\\]/);
  requireThat(
    !isAbsolute(file) &&
      !file.includes(':') &&
      /\.(jpe?g|png|webp)$/i.test(file) &&
      pieces.every((p) => p && !p.startsWith('.') && !reserved.test(p) && !/[. ]$/.test(p)),
    'Use project-relative PNG, JPEG or WebP paths.',
  );
  const path = join(root, ...pieces);
  try {
    const st = await lstat(path);
    requireThat(
      st.isFile() &&
        !st.isSymbolicLink() &&
        inside(root, path) &&
        relative(path, await realpath(path)) === '',
      'Invalid local image.',
    );
    return path;
  } catch {
    fail('Input must be a regular file inside the project without symlinks.');
  }
}
export async function temporary(out: string) {
  await assertFolder(out);
  const path = join(out, `.${randomUUID()}.part`);
  const file = await open(path, 'wx', 0o600);
  await file.close();
  return path;
}
export async function discard(path?: string) {
  if (path) await unlink(path).catch(() => undefined);
}
/** Hard linking an exclusive, fsynced file publishes it without any replace window. */
export async function saveFile(out: string, temp: string, name: string) {
  requireThat(dirname(temp) === out && basename(temp).endsWith('.part'), 'Invalid staging file.');
  try {
    await assertFolder(out);
    requireThat(
      /^[-\w.]+$/.test(name) && !name.startsWith('.') && !reserved.test(name) && basename(name) === name,
      'Invalid output name.',
    );
    const file = await open(temp, 'r+');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    const finalPath = join(out, name);
    await link(temp, finalPath);
    return finalPath;
  } catch {
    fail('Could not publish a complete file. Check permissions and available space.');
  } finally {
    await discard(temp);
  }
}
