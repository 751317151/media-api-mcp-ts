import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig, schema } from '../src/core/config.js';
import { presetConfig, presets } from '../src/providers/presets.js';
import { parseTool, toolList } from '../src/tools.js';

describe('published documentation', () => {
  it.each(['README.md', 'README.en.md'])('validates the two-step workflow in %s', async (file) => {
    const doc = await readFile(file, 'utf8');
    const sample = doc.match(/\{"workflow_id":[^\x60]+?\]\}/)?.[0];
    expect(sample).toBeDefined();
    const input = JSON.parse(sample ?? '');
    const [, plan] = parseTool('media_plan_workflow', input);
    expect(plan.steps).toMatchObject([
      { tool: 'media_generate_image' },
      { tool: 'media_generate_video', image_from: 1 },
    ]);
    for (const step of plan.steps ?? []) parseTool(step.tool, step.arguments);
    const [, recover] = parseTool('media_run_workflow', {
      ...input,
      plan_id: '0'.repeat(64),
      recover_only: true,
    });
    expect(recover.recover_only).toBe(true);
  });
  it('keeps the exported schema, packaged templates and presets usable', async () => {
    expect(JSON.parse(await readFile('docs/config.schema.json', 'utf8'))).toEqual(schema());
    for (const f of await readdir('examples'))
      if (f.endsWith('.json')) {
        const text = await readFile(resolve('examples', f), 'utf8');
        expect(() => parseConfig(JSON.parse(text)), f).not.toThrow();
      }
    expect(parseConfig(await presetConfig(presets.join(','))).defaults).toMatchObject({
      image: 'openai',
      image_to_image: 'openai',
      video: 'runway',
      music: 'elevenlabs',
    });
  });
  it('validates the guide template and the example tool arguments and checks local links', async () => {
    const readme = await readFile('README.md', 'utf8');
    const [references, parameters] = Array.from(
      readme.matchAll(/\x60{3}jsonl\r?\n([\s\S]*?)\x60{3}/g),
      (match) => match[1]?.trim().split(/\r?\n/) ?? [],
    );
    expect(references).toHaveLength(2);
    expect(parseTool('media_generate_image', JSON.parse(references?.[0] ?? 'null'))[1].image).toBe(
      'art/city.png',
    );
    expect(parseTool('media_generate_image', JSON.parse(references?.[1] ?? 'null'))[1].images).toHaveLength(
      2,
    );
    const tools = toolList.filter(
      (t) => t.name.startsWith('media_generate_') || t.name === 'media_edit_image',
    );
    expect(parameters).toHaveLength(tools.length);
    for (const [i, t] of tools.entries())
      expect(parseTool(t.name, JSON.parse(parameters?.[i] ?? 'null'))[0]).toEqual(t.name);
    for (const file of ['README.md', 'README.en.md', 'docs/providers.md', 'docs/migration.md']) {
      const doc = await readFile(file, 'utf8');
      if (file.startsWith('README')) for (const tool of toolList) expect(doc).toContain(tool.name);
      for (const [, url] of doc.matchAll(/\]\(([^)]+)\)/g)) {
        if (!url || url.startsWith('https://')) continue;
        const [path, heading] = url.split('#');
        const target = resolve(dirname(file), path || file);
        expect(existsSync(target), url).toBe(true);
        if (heading) {
          const markdown = await readFile(target, 'utf8');
          const headings = Array.from(markdown.matchAll(/^#{1,6}\s+(.+)$/gm), ([, title]) =>
            title
              ?.trim()
              .toLowerCase()
              .replace(/[^\p{L}\p{N}_ -]/gu, '')
              .replaceAll(' ', '-'),
          );
          expect(headings, url).toContain(heading);
        }
      }
      for (const [, json] of doc.matchAll(/\x60{3}json\r?\n([\s\S]*?)\x60{3}/g))
        expect(() => parseConfig(JSON.parse(json ?? ''))).not.toThrow();
    }
  });
});
