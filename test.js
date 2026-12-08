import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { apiOperation, searchPages } from './lib.js';

test('searchPages ranks title matches first and skips misses', () => {
  const pages = [
    { url: 'u/a', title: 'Errors', description: 'Every error', markdown: '# Errors\n\nplate_type_required means no plate.' },
    { url: 'u/b', title: 'Callbacks', description: 'Signed events', markdown: '# Callbacks\n\nVerify the signature.' },
    { url: 'u/c', title: 'Slices', description: '', markdown: '# Slices\n\nSee errors.' },
  ];
  const hits = searchPages(pages, 'errors');
  assert.deepEqual(hits.map((h) => h.url), ['u/a', 'u/c']);
  assert.equal(searchPages(pages, 'plate_type_required')[0].excerpt, 'plate_type_required means no plate.');
  assert.deepEqual(searchPages(pages, 'zzz'), []);
});

test('apiOperation finds the endpoint by docs slug and pulls in its schemas', () => {
  const spec = {
    paths: { '/v1/slices/{id}': { get: { summary: 'Get a slice', responses: { 200: { $ref: '#/components/schemas/Slice' } } } } },
    components: { schemas: { Slice: { properties: { price: { $ref: '#/components/schemas/Price' } } }, Price: {}, Unused: {} } },
  };
  const op = apiOperation(spec, 'get-slices-id');
  assert.equal(op.path, '/v1/slices/{id}');
  assert.deepEqual(Object.keys(op.schemas).sort(), ['Price', 'Slice']);
  assert.equal(apiOperation(spec, 'post-slices'), undefined);
});

// Talks to the live docs and the public catalogue; no API key needed.
test('the server answers docs and catalogue calls over stdio', async () => {
  // A wrong key must not break the public tools.
  const env = { ...process.env, SUPERSLICE_API_KEY: 'sk_live_wrong' };
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['index.js'], env }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.equal(names.length, 18);
    assert.ok(names.includes('upload_presets') && names.includes('set_pricing'));
    const text = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;

    assert.match(await text('search_docs', { query: 'verify callback signature' }), /docs\.superslice\.co\/callbacks/);
    assert.match(await text('read_doc', { page: '/callbacks' }), /Superslice-Signature/);
    assert.match(await text('read_doc', { page: 'https://docs.superslice.co/api/post-slices' }), /"method": "POST"/);

    const engines = await (await fetch('https://api.superslice.co/v1/engines')).json();
    const release = engines.data.find((e) => e.slicer === 'bambu-studio' && e.status === 'active').id;
    const printers = JSON.parse(await text('list_catalogue', { release, kind: 'printers' }));
    assert.ok(printers.data.some((p) => p.name === 'Bambu Lab A1 0.4 nozzle'));
    const filaments = await text('list_catalogue', { release, kind: 'filaments', printer: 'Bambu Lab A1 0.4 nozzle' });
    assert.match(filaments, /Bambu PLA Basic @BBL A1/);

    const wrongKey = await client.callTool({ name: 'get_slice', arguments: { id: 'job_x' } });
    assert.equal(wrongKey.isError, true);
    assert.match(wrongKey.content[0].text, /"code": "unauthorized"/);
  } finally {
    await client.close();
  }
});
