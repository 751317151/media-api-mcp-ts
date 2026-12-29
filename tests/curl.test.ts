import { expect, test } from 'vitest';
import { parseConfig, resolveModel } from '../src/core/config.js';
import { assets, controlsFor, type Prepared, prepare } from '../src/providers/adapter.js';
import { importedDraft, parseCurl } from '../web/curl.js';
import { saveDraft, setImageFormat } from '../web/profile.js';

const endpoint = 'https://mengmaai.pro/v1/images/generations';
const example = `curl ${endpoint} \\
  -H "Authorization: Bearer sk-example-only" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-image-2.6-flare","prompt":"一只在太空里的橘猫","size":"1024x1024","n":1}'`;
const file = { data: Buffer.from('reference'), mime: 'image/png', extension: 'png' };
const form = (req: Prepared) =>
  new Response(new Uint8Array(req.body), { headers: { 'Content-Type': req.contentType } }).formData();
function load(source: string, reference = false) {
  const parsed = parseCurl(source);
  const draft = importedDraft(parsed, 'studio', reference);
  const config = parseConfig(saveDraft(null, draft));
  return { config, target: resolveModel(config, parsed.action, {}) };
}

test('Mengma keeps the generation URL and requires explicit opt-in for multipart on the same route', async () => {
  const { target, config } = load(example.replaceAll('\n', '\r\n'));
  expect(target.profile).toMatchObject({
    base_url: 'https://mengmaai.pro/v1',
    auth: { type: 'bearer' },
    images: { max_count: 1, response_format: 'omit' },
  });
  expect(target.op.path).toBe('images/generations');
  expect(JSON.stringify(config)).not.toMatch(/sk-example|橘猫/);
  expect(() => resolveModel(config, 'image_to_image', {})).toThrow();
  const generated = await prepare(target, { prompt: 'new prompt' }, []);
  expect(JSON.parse(generated.body.toString())).toEqual({
    model: 'gpt-image-2.6-flare',
    prompt: 'new prompt',
    size: '1024x1024',
    n: 1,
  });
  expect(
    assets({ data: [{ url: 'https://example.test/a.png' }, { b64_json: 'YQ==' }] }, target.op.result, 2),
  ).toEqual([
    { position: '0', url: 'https://example.test/a.png' },
    { position: '1', inline: 'YQ==' },
  ]);
  const ref = resolveModel(load(example, true).config, 'image_to_image', {});
  expect(ref.op).toMatchObject({ path: target.op.path, transport: 'multipart', max_input_images: 1 });
  const result = await form(await prepare(ref, { prompt: 'variation' }, [file]));
  expect(result.get('prompt')).toBe('variation');
  expect(await (result.get('image') as File).text()).toBe('reference');
  await expect(prepare(ref, { prompt: 'variation' }, [file, file])).rejects.toThrow(/single/);
});
test.each(['image', 'image[]'])(
  'multipart preserves %s field and order without copying filenames',
  async (key) => {
    const { target } = load(
      `curl.exe -XPOST --url=${endpoint} --header 'X-API-Key: dummy' -Fmodel=m -F 'prompt=old' --form '${key}=@private name.png' -F'${key}=@second.jpg' -Fn=2 -Fresponse_format=b64_json`,
    );
    expect(target.action).toBe('image_to_image');
    expect(target.profile.auth).toMatchObject({ type: 'header', header: 'X-API-Key' });
    expect(JSON.stringify(target)).not.toMatch(/dummy|private|second|old/);
    expect(target.op.max_input_images).toBe(2);
    const data = await form(
      await prepare(target, { prompt: 'current', n: 2 }, [file, { ...file, data: Buffer.from('last') }]),
    );
    expect(await Promise.all(data.getAll(key).map((v) => (v as File).text()))).toEqual([
      'reference',
      'last',
    ]);
    expect(data.get('n')).toBe('2');
    expect(data.get('response_format')).toBe('b64_json');
    expect(data.has('size')).toBe(false);
  },
);
test.each([
  ['images/edits', 'edit'],
  ['videos/from-image', 'image_video'],
  ['videos/generations', 'image_video'],
])('recognizes multipart %s', async (path, action) => {
  const { target } = load(
    `curl http://localhost:444/v2/${path} -F model=m -F prompt=demo -F image=@test.jpg`,
  );
  expect(target.action).toBe(action);
  expect((await form(await prepare(target, { prompt: 'new' }, [file]))).has('image')).toBe(true);
});
test.each([
  ['videos/generations', 'video', { prompt: 'old', duration: 6, fps: 24, size: '1280x720' }],
  ['audio/speech', 'speech', { input: 'old', voice: 'alloy', speed: 1.5 }],
  ['audio/speech', 'speech', { text: 'old' }],
  ['audio/generations', 'audio', { prompt: 'old', duration: 2.5 }],
  ['music/generations', 'music', { prompt: 'old' }],
  ['images/generations', 'image', { prompt: 'old', response_format: 'url' }],
] as const)('maps %s to %s and transmits only example fields', async (path, action, fields) => {
  const { target } = load(
    `curl -sS https://api.example.test/api/${path} --json '${JSON.stringify({ model: 'm', ...fields })}'`,
  );
  expect(target.action).toBe(action);
  const req = await prepare(target, action === 'speech' ? { text: 'new' } : { prompt: 'new' }, []);
  expect(JSON.parse(req.body.toString())).toEqual({
    model: 'm',
    ...fields,
    ['input' in fields ? 'input' : 'text' in fields ? 'text' : 'prompt']: 'new',
  });
  if (action === 'image') expect(controlsFor(target.op, target.action)).toEqual([]);
});
test('response format edits follow both compact image templates while leaving custom mappings alone', async () => {
  const source = `curl ${endpoint} --json '{"model":"m","prompt":"example"}'`;
  const draft = importedDraft(parseCurl(source), 'studio', true);
  for (const format of ['url', 'b64_json', 'omit'] as const) {
    draft.profile = setImageFormat(draft.profile, format);
    const config = parseConfig(saveDraft(null, draft));
    const generated = await prepare(resolveModel(config, 'image', {}), { prompt: 'new' }, []);
    const uploaded = await form(
      await prepare(resolveModel(config, 'image_to_image', {}), { prompt: 'new' }, [file]),
    );
    expect(JSON.parse(generated.body.toString())).toEqual({
      model: 'm',
      prompt: 'new',
      ...(format === 'omit' ? {} : { response_format: format }),
    });
    expect(uploaded.get('response_format')).toBe(format === 'omit' ? null : format);
  }
  const custom = { path: 'custom', body: { input: '{{prompt}}' } };
  expect(
    setImageFormat({ base_url: endpoint, images: { generate: custom } }, 'url').images?.generate,
  ).toEqual(custom);
});
test('custom path requires an explicit capability and accepts escaped double quotes', () => {
  const source = `curl https://api.example.test/v2/create --data-raw "{\\"model\\":\\"demo\\",\\"prompt\\":\\"example\\"}"`;
  expect(() => parseCurl(source)).toThrow(/选择/);
  expect(parseCurl(source, 'music')).toMatchObject({
    action: 'music',
    op: { path: 'create' },
    profile: { base_url: 'https://api.example.test/v2', auth: { type: 'none' } },
  });
});
test.each([
  'curl -d @file',
  'curl -H @file',
  'curl --config file',
  `${example} | echo hi`,
  `${example}; echo hi`,
  `${example}\ncurl other`,
  `${example} -L`,
  `${example} --location`,
  `${example} "`,
  `${example} \\`,
  `${example} -H "X-API-Key: $(command)"`,
  `${example} -H "X-API-Key: \`command\`"`,
  `${example} -F image=@file`,
  `${example} -d {}`,
  `${example} -X GET`,
  `${example} -H "Cookie: dummy"`,
  example.replace('https:', 'http:'),
  example.replace(endpoint, `${endpoint}?key=dummy`),
  example.replace(endpoint, 'https://a:b@example.test/images/generations'),
  example.replace('1024x1024', '32x32'),
  example.replace('"n":1', '"n":5'),
  example.replace('"n":1', '"other":1'),
  example.replace('"n":1', '"response_format":"invalid"'),
  example.replace('橘猫', '猫'.repeat(12000)),
  example.replace('一只在太空里的橘猫', ''),
  example.replace('gpt-image-2.6-flare', 'sk-example'),
  example.replace('application/json', 'text/plain'),
  ...[
    '-d invalid',
    '-d []',
    '-Fmodel=m -Fprompt=old -Fimage=@-',
    '-Fmodel=m -Fprompt=old -Fimage=@one -Fimage[]=@two',
    '-Fmodel=m -Fprompt=@file',
    '-Fmodel=m -Fprompt=old -Fprompt=again',
    '-Fmodel=m -Fprompt=old -Fimage=@a -Fimage=@b -Fimage=@c -Fimage=@d -Fimage=@e',
  ].map((args) => `curl ${endpoint} ${args}`),
])('rejects unsupported request %# without echoing example data', (source) => {
  expect(() => parseCurl(source)).toThrow(/^(?!.*(?:dummy|example-only|橘猫)).+$/);
});
