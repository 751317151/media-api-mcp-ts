import { readFile } from 'node:fs/promises';
import { actions, operation, parseConfig } from '../core/config.js';
import { requireThat } from '../core/errors.js';

export const presets = ['openai', 'gemini', 'flux', 'runway', 'elevenlabs', 'mengma'] as const;
/** One file per preset, shared with the examples, CLI and local console. */
export async function presetConfig(names: string, useKeyStore = false) {
  const profiles: Record<string, unknown> = {};
  const defaults: Record<string, string> = {};
  const list = names.split(',').map((n) => n.trim());
  for (const name of list) {
    requireThat(
      presets.some((p) => p === name) && !Object.hasOwn(profiles, name),
      'Unknown or repeated preset. See --help.',
    );
    const file = new URL(`../../examples/${name}.json`, import.meta.url);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const profile = parseConfig(raw).profiles[name];
    requireThat(profile, 'Invalid bundled preset.');
    if (useKeyStore) delete raw.profiles[name].auth.key_env;
    profiles[name] = raw.profiles[name];
    for (const action of actions) if (operation(profile, action)) defaults[action] ??= name;
  }
  return { version: 2, default: list[0], defaults, profiles };
}
