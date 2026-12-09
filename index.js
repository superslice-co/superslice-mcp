#!/usr/bin/env node
import { openAsBlob } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { apiOperation, searchPages } from './lib.js';

const VERSION = '0.1.5';
const API = (process.env.SUPERSLICE_API_URL ?? 'https://api.superslice.co').replace(/\/$/, '');
const DOCS = 'https://docs.superslice.co';
// An unset variable can arrive as an empty string or as the literal "${SUPERSLICE_API_KEY}" from a client's config.
const KEY = /^sk_/.test(process.env.SUPERSLICE_API_KEY ?? '') ? process.env.SUPERSLICE_API_KEY : undefined;
const UA = `superslice-mcp/${VERSION}`;

class ApiError extends Error {
  constructor(status, body) {
    super(body?.title ?? `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

// Public endpoints go without the key, so a wrong key can't break docs and catalogue lookups.
async function api(path, init = {}, { auth = true } = {}) {
  const headers = { 'User-Agent': UA, ...init.headers };
  if (KEY && auth) headers.Authorization = `Bearer ${KEY}`;
  const res = await fetch(API + path, { ...init, headers });
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body);
  return body;
}

const needKey = () => {
  if (!KEY) throw new Error('SUPERSLICE_API_KEY is not set. Create a key at https://app.superslice.co/keys and set it in the environment the MCP server starts in.');
};

const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });

// Every tool returns errors as text the agent can act on, never a crash.
const tool = (fn) => async (args) => {
  try {
    return ok(await fn(args));
  } catch (err) {
    const text = err instanceof ApiError
      ? JSON.stringify({ status: err.status, ...err.body, docs: err.body?.code ? `${DOCS}/errors#${err.body.code}` : undefined }, null, 2)
      : String(err.message ?? err);
    return { content: [{ type: 'text', text }], isError: true };
  }
};

// Docs: one JSON file with every page's Markdown, fetched once per session.
let pagesPromise;
const pages = () => (pagesPromise ??= fetch(`${DOCS}/llms.json`, { headers: { 'User-Agent': UA } }).then((r) => {
  if (!r.ok) throw new Error(`Couldn't load the docs (HTTP ${r.status}). Read ${DOCS}/llms-full.txt instead.`);
  return r.json();
}).catch((err) => { pagesPromise = undefined; throw err; }));

const SLICERS = ['bambu-studio', 'creality-print', 'elegoo-slicer', 'orca-slicer', 'prusa-slicer'];
const presetRef = z.union([z.string(), z.object({ preset_id: z.string() })])
  .describe('A catalogue name from list_catalogue, or { "preset_id": "pst_..." } for a partner preset');
const sliceDone = (s) => s.status === 'succeeded' || s.status === 'failed';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Partner presets validate after an upload or a rename; wait up to 3 minutes so the next slice can use them.
async function validated(presets) {
  const deadline = Date.now() + 3 * 60_000;
  while (presets.some((p) => p.status === 'validating') && Date.now() < deadline) {
    await sleep(3000);
    presets = await Promise.all(presets.map((p) => (p.status === 'validating' ? api(`/v1/presets/${p.id}`) : p)));
  }
  return presets;
}
const json = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const id = (prefix) => z.string().describe(`An id such as "${prefix}_..."`);

async function localFile(file, extensions) {
  const path = resolve(file);
  if (!extensions.includes(extname(path).toLowerCase())) throw new Error(`The file must be one of: ${extensions.join(', ')}.`);
  return [await openAsBlob(path), basename(path)];
}

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const REPLACE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

const server = new McpServer({ name: 'superslice', version: VERSION }, {
  instructions: `Superslice slices 3D models on the real desktop slicer engines and returns print time, filament and a price.
Use search_docs and read_doc to answer questions about the API; the docs are the source of truth.
Names: the catalogue holds the presets each slicer release ships with (list_catalogue). Partner presets are the user's own, uploaded from a desktop slicer (upload_presets); slice with them by preset_id.
Never guess a preset name: look it up.
slice_model runs a real slice that counts toward the user's plan, except a repeat of the same file and settings, which is free.
Tools that change the organisation (pricing rules, slicer versions, partner presets, models) act on the user's live account: say what you will change before you call them.`,
});

const register = (name, config, fn) => server.registerTool(name, config, tool(fn));

// Docs

register('search_docs', {
  title: 'Search the Superslice docs',
  description: 'Search the Superslice docs (guides, SDK pages and the API reference). Returns the best pages with a link and a matching line. Read a page in full with read_doc.',
  inputSchema: { query: z.string().describe('Words to look for, such as "verify callback signature" or "plate_type_required"') },
  annotations: READ,
}, async ({ query }) => {
  const hits = searchPages(await pages(), query);
  return hits.length ? hits : `Nothing matched "${query}". Try other words, or read ${DOCS}/llms.txt for the list of pages.`;
});

register('read_doc', {
  title: 'Read a Superslice docs page',
  description: 'Read one docs page as Markdown, by its URL or path, such as "/callbacks" or "https://docs.superslice.co/sdks/python". API reference pages (/api/...) also include the endpoint\'s full OpenAPI description with its schemas.',
  inputSchema: { page: z.string().describe('A docs URL or path') },
  annotations: READ,
}, async ({ page }) => {
  const path = '/' + page.replace(/^https?:\/\/[^/]+/, '').replace(/[#?].*$/, '').replace(/^\/+|\/+$/g, '');
  const found = (await pages()).find((p) => p.url.replace(/\/$/, '') === (DOCS + path).replace(/\/$/, ''));
  if (!found) return `No page at ${path}. Use search_docs to find one, or read ${DOCS}/llms.txt for the list of pages.`;
  if (!path.startsWith('/api/')) return found.markdown;
  const op = apiOperation(await api('/openapi.json', {}, { auth: false }), path.slice('/api/'.length));
  return op ? `${found.markdown}\n\n## OpenAPI\n\n\`\`\`json\n${JSON.stringify(op, null, 2)}\n\`\`\`` : found.markdown;
});

// Slicer versions and the catalogue

register('list_slicers', {
  title: 'List slicers and releases',
  description: 'The engine releases you can slice on. With an API key: the organisation\'s setting for each slicer, the releases it allows and the default (GET /v1/slicers). Without one: every release (GET /v1/engines).',
  inputSchema: {},
  annotations: READ,
}, () => (KEY ? api('/v1/slicers') : api('/v1/engines', {}, { auth: false })));

register('set_slicer_versions', {
  title: 'Change which versions a slicer runs',
  description: 'Turn a slicer off, follow its latest release, or allow only chosen slicer versions (PUT /v1/slicers/{slicer}). Changes the organisation\'s live setting. read_doc "/api/put-slicers-slicer" shows the full shape.',
  inputSchema: {
    slicer: z.enum(SLICERS),
    mode: z.enum(['off', 'latest', 'pick']),
    versions: z.array(z.object({
      app_version: z.string().describe('Such as "02.09.01.70"'),
      presets: z.string().optional().describe('"latest" (the default) or a preset version such as "02.09.00.74"'),
    }).passthrough()).optional().describe('Required for mode "pick"'),
  },
  annotations: REPLACE,
}, ({ slicer, ...body }) => { needKey(); return api(`/v1/slicers/${slicer}`, { method: 'PUT', ...json(body) }); });

register('list_catalogue', {
  title: 'List catalogue names',
  description: 'Exact printer, process, filament or plate type names that one engine release ships with. List printers first; the others need a printer. Use the names exactly as returned.',
  inputSchema: {
    release: z.string().describe('Release id, such as "bambu-studio@02.09.01.70+02.09.00.74", from list_slicers'),
    kind: z.enum(['printers', 'processes', 'filaments', 'plate_types']),
    printer: z.string().optional().describe('Printer name; required for processes, filaments and plate_types'),
  },
  annotations: READ,
}, ({ release, kind, printer }) => {
  if (kind !== 'printers' && !printer) throw new Error(`Pass a printer to list ${kind}. List printers first.`);
  const q = printer ? `?printer=${encodeURIComponent(printer)}` : '';
  return api(`/v1/engines/${encodeURIComponent(release)}/${kind.replace('_', '-')}${q}`, {}, { auth: false });
});

// Partner presets

register('upload_presets', {
  title: 'Upload partner presets',
  description: 'Upload printer, process or filament presets exported from a desktop slicer, then wait while each is validated on every allowed release (the validation slices are free). Returns each preset with its preset_id and status. Slice with { "preset_id": "pst_..." }.',
  inputSchema: {
    file: z.string().describe('Path to the exported file: .json, .zip, .bbscfg, .bbsflmt, .elegoo_printer, .elegoo_filament, .orca_printer or .orca_filament, or .ini for PrusaSlicer. At most 1 MB'),
    slicer: z.enum(SLICERS).optional().describe('Which slicer it came from. Needed except for .ini'),
    wait: z.boolean().default(true).describe('Wait up to 3 minutes for validation to finish'),
  },
  annotations: WRITE,
}, async ({ file, slicer, wait }) => {
  needKey();
  const body = new FormData();
  body.append('file', ...(await localFile(file, ['.json', '.zip', '.bbscfg', '.bbsflmt', '.elegoo_printer', '.elegoo_filament', '.orca_printer', '.orca_filament', '.ini'])));
  if (slicer) body.append('slicer', slicer);
  const { data } = await api('/v1/presets', { method: 'POST', body });
  return { data: wait ? await validated(data) : data };
});

register('list_partner_presets', {
  title: 'List partner presets',
  description: 'The presets the organisation uploaded, with their ids and status.',
  inputSchema: {},
  annotations: READ,
}, () => { needKey(); return api('/v1/presets'); });

register('get_partner_preset', {
  title: 'Get a partner preset',
  description: 'One partner preset: its settings, its validation status on each release, and the pricing lines that use it.',
  inputSchema: { id: id('pst') },
  annotations: READ,
}, ({ id }) => { needKey(); return api(`/v1/presets/${encodeURIComponent(id)}`); });

register('rename_partner_preset', {
  title: 'Rename a partner preset',
  description: 'Rename a partner preset. It is validated again on every allowed release, and this waits for that, like upload_presets.',
  inputSchema: {
    id: id('pst'),
    name: z.string().min(1).max(120),
    wait: z.boolean().default(true).describe('Wait up to 3 minutes for validation to finish'),
  },
  annotations: WRITE,
}, async ({ id, name, wait }) => {
  needKey();
  const preset = await api(`/v1/presets/${encodeURIComponent(id)}`, { method: 'PATCH', ...json({ name }) });
  return wait ? (await validated([preset]))[0] : preset;
});

register('delete_partner_preset', {
  title: 'Delete a partner preset',
  description: 'Delete a partner preset. Pricing lines that give it its own amount are removed too (see used_in_pricing on get_partner_preset).',
  inputSchema: { id: id('pst') },
  annotations: { ...REPLACE, idempotentHint: true },
}, async ({ id }) => { needKey(); await api(`/v1/presets/${encodeURIComponent(id)}`, { method: 'DELETE' }); return `Deleted ${id}.`; });

// Slices and models

register('slice_model', {
  title: 'Slice a 3D model',
  description: 'Slice a model on the real engine and return print time, filament grams and the price (when pricing rules are set). Give exactly one of file (a local .stl or .3mf path), url or model_id. Waits for the result by default. A real slice counts toward the plan, except a repeat of the same file and settings, which is free.',
  inputSchema: {
    file: z.string().optional().describe('Path to a local .stl or .3mf file, relative to the project'),
    url: z.string().optional().describe('Public HTTPS URL of a .stl or .3mf file'),
    model_id: z.string().optional().describe('A model already uploaded, such as "mdl_..."'),
    slicer: z.enum(SLICERS),
    printer: presetRef,
    process: presetRef,
    filament: presetRef,
    plate_type: z.string().optional().describe('Required when the printer has plate types'),
    engine_release: z.string().optional().describe('Defaults to the newest release the organisation allows'),
    scale: z.number().min(10).max(1000).optional().describe("The model's size in percent; 100 is as uploaded. Not on creality-print"),
    orient: z.boolean().optional().describe('Let the slicer turn the model to need the fewest supports. bambu-studio, elegoo-slicer and orca-slicer only'),
    supports: z.object({ enabled: z.boolean().optional(), type: z.string().optional(), build_plate_only: z.boolean().optional() }).optional(),
    overrides: z.record(z.string(), z.string()).optional().describe('Engine setting keys and values, as strings'),
    model_settings: z.enum(['preset', 'model', 'both']).optional().describe('3MF only: whose process settings count'),
    callback_url: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    wait: z.boolean().default(true).describe('Wait up to 5 minutes for the result'),
  },
  annotations: WRITE,
}, async ({ file, url, model_id, wait, ...settings }) => {
  needKey();
  if ([file, url, model_id].filter(Boolean).length !== 1) throw new Error('Give exactly one of file, url or model_id.');
  const request = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined));
  let slice;
  if (file) {
    const body = new FormData();
    body.append('file', ...(await localFile(file, ['.stl', '.3mf'])));
    body.append('request', JSON.stringify(request));
    slice = await api('/v1/slices', { method: 'POST', body });
  } else {
    slice = await api('/v1/slices', { method: 'POST', ...json({ ...request, model: url ? { source_url: url } : { id: model_id } }) });
  }
  const deadline = Date.now() + 5 * 60_000;
  while (wait && !sliceDone(slice) && Date.now() < deadline) {
    await sleep(2000);
    slice = await api(`/v1/slices/${slice.id}`);
  }
  return sliceDone(slice) ? slice : { ...slice, note: `Still ${slice.status}. Check again with get_slice.` };
});

register('get_slice', {
  title: 'Get a slice',
  description: 'Read a slice by id: its status, and when it has finished, print time, filament, price or the error.',
  inputSchema: { id: id('job') },
  annotations: READ,
}, ({ id }) => { needKey(); return api(`/v1/slices/${encodeURIComponent(id)}`); });

register('list_slices', {
  title: 'List slices',
  description: 'The organisation\'s slices, newest first. Pass next_cursor from one page to get the next.',
  inputSchema: { limit: z.number().int().min(1).max(200).optional(), cursor: z.string().optional() },
  annotations: READ,
}, ({ limit, cursor }) => {
  needKey();
  const q = new URLSearchParams(Object.entries({ limit, cursor }).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
  return api(`/v1/slices${q.size ? `?${q}` : ''}`);
});

register('get_model', {
  title: 'Get a model',
  description: 'A model\'s file name, size and when its file expires. Reuse it in slice_model with model_id.',
  inputSchema: { id: id('mdl') },
  annotations: READ,
}, ({ id }) => { needKey(); return api(`/v1/models/${encodeURIComponent(id)}`); });

register('delete_model', {
  title: 'Delete a model\'s file',
  description: 'Delete a model\'s file now instead of when it expires. Fails with model_in_use while a slice needs it.',
  inputSchema: { id: id('mdl') },
  annotations: REPLACE,
}, async ({ id }) => { needKey(); await api(`/v1/models/${encodeURIComponent(id)}`, { method: 'DELETE' }); return `Deleted the file of ${id}.`; });

// Pricing rules

register('get_pricing', {
  title: 'Get pricing rules',
  description: 'The organisation\'s pricing rules, or null when none are set.',
  inputSchema: {},
  annotations: READ,
}, () => { needKey(); return api('/v1/pricing'); });

register('set_pricing', {
  title: 'Set pricing rules',
  description: 'Replace the organisation\'s pricing rules (PUT /v1/pricing). Every slice that succeeds from then on carries a price. Read the current rules with get_pricing first, and read_doc "/pricing" and "/api/put-pricing" for lines and variations.',
  inputSchema: {
    enabled: z.boolean(),
    currency: z.string().describe('ISO 4217 code, such as "USD"'),
    minimum: z.string().describe('Minimum price, as a decimal string such as "5.00"; "0" for none'),
    lines: z.array(z.object({
      name: z.string(),
      basis: z.enum(['gram', 'hour', 'order', 'percent']),
      amount: z.string().describe('Decimal string, such as "0.04"'),
    }).passthrough()).describe('Lines may also carry variations; see read_doc "/api/put-pricing"'),
  },
  annotations: REPLACE,
}, (body) => { needKey(); return api('/v1/pricing', { method: 'PUT', ...json(body) }); });

register('delete_pricing', {
  title: 'Remove pricing rules',
  description: 'Remove the organisation\'s pricing rules. Slices stop carrying a price.',
  inputSchema: {},
  annotations: REPLACE,
}, async () => { needKey(); await api('/v1/pricing', { method: 'DELETE' }); return 'Pricing rules removed.'; });

await server.connect(new StdioServerTransport());
