import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export async function checkStdio({ root, config, calls }, { base, dummy, output, name }) {
  const client = new Client(
    { name: 'console-form-test', version: '1.0.0' },
    { capabilities: { roots: {} } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'serve'],
    cwd: base,
    env: {
      MEDIA_API_CONFIG: config,
      MEDIA_UI_MOCK_ONLY: dummy,
      MEDIA_API_TASK_KEY: randomBytes(32).toString('base64'),
    },
  });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(root).href }] }));
  try {
    await client.connect(transport);
    const invoke = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, `Failed ${name}`);
      return result.structuredContent;
    };
    const list = await invoke('media_list_models', { profile: 'form_bridge', capability: 'image' });
    assert.deepEqual(
      list.models.map((m) => m.model),
      ['bridge-test', 'alternative-a', 'alternative-b'],
    );
    assert.equal(
      list.models.every((m) => m.configured && m.async),
      true,
    );
    assert.deepEqual(calls, []);
    const pending = await invoke('media_generate_image', { prompt: 'form integration', wait: false });
    const result = await invoke('media_get_task', { task_id: pending.task_id, preview: false });
    assert.equal(result.files.length, 1);
    await invoke('media_set_asset_tags', { asset_id: result.media[0].asset_id, tags: ['选片'] });
    assert.deepEqual(await readFile(result.files[0]), await readFile(join(output, name)));
    assert.deepEqual(calls, ['POST /v1/images/generations', 'GET /v1/jobs/bridge']);
    for (const capability of ['image_to_image', 'edit']) {
      const refs = await invoke('media_list_models', { profile: 'form_bridge', capability });
      assert.deepEqual(
        refs.models.map((m) => [m.capability, m.model, m.max_input_images]),
        [[capability, 'image-photo-v3', 3]],
      );
    }
    const excessive = await client.callTool({
      name: 'media_generate_image',
      arguments: { prompt: 'do not submit', images: Array(4).fill(`art_source/images/${name}`) },
    });
    assert.equal(excessive.isError, true);
    assert.equal(excessive.structuredContent.submitted, false);
    const variation = await invoke('media_generate_image', {
      prompt: 'MCP variation',
      image: `art_source/images/${name}`,
    });
    assert.equal(variation.files.length, 1);
    const published = await invoke('media_list_assets', { kind: 'image', query: ' PNG ', limit: 1 });
    assert.equal(typeof published.next_cursor, 'string');
    const more = await invoke('media_list_assets', {
      kind: 'image',
      query: 'png',
      cursor: published.next_cursor,
    });
    assert.equal(more.next_cursor, null);
    assert.equal(more.items.length + 1, published.total);
    assert.ok(more.items.every((item) => item.asset_id !== published.items[0].asset_id));
    assert.notEqual(variation.files[0], join(output, name));
    assert.deepEqual(await readFile(variation.files[0]), await readFile(join(output, name)));
    assert.deepEqual(calls.splice(0), [
      'POST /v1/images/generations',
      'GET /v1/jobs/bridge',
      'POST /v1/variations',
    ]);
  } finally {
    await client.close();
  }
}
