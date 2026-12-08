#!/usr/bin/env node
import { openAsBlob } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { apiOperation, searchPages } from './lib.js';

const VERSION = '0.1.0';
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

const SLICERS = ['bambu-studio', 'creality-print', 'elegoo-slicer', 'prusa-slicer'];
const presetRef = z.union([z.string(), z.object({ preset_id: z.string() })]);
const done = (s) => s.status === 'succeeded' || s.status === 'failed';

const server = new McpServer({ name: 'superslice', version: VERSION }, {
  instructions: `Superslice slices 3D models on the real desktop slicer engines and returns print time, filament and a price.
Use search_docs and read_doc to answer questions about the API before writing integration code; the docs are the source of truth.
Use list_slicers and list_presets to find exact preset names; never guess them.
slice_model runs a real slice that counts toward the user's plan, except a repeat of the same file and settings, which is a free cache hit.`,
});

server.registerTool('search_docs', {
  title: 'Search the Superslice docs',
  description: 'Search the Superslice docs (guides, SDK pages and the API reference). Returns the best pages with a link and a matching line. Read a page in full with read_doc.',
  inputSchema: { query: z.string().describe('Words to look for, such as "verify callback signature" or "plate_type_required"') },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, tool(async ({ query }) => {
  const hits = searchPages(await pages(), query);
  return hits.length ? hits : `Nothing matched "${query}". Try other words, or read ${DOCS}/llms.txt for the list of pages.`;
}));

server.registerTool('read_doc', {
  title: 'Read a Superslice docs page',
  description: 'Read one docs page as Markdown, by its URL or path, such as "/callbacks" or "https://docs.superslice.co/sdks/python". API reference pages (/api/...) also include the endpoint\'s full OpenAPI description with its schemas.',
  inputSchema: { page: z.string().describe('A docs URL or path') },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, tool(async ({ page }) => {
  const path = '/' + page.replace(/^https?:\/\/[^/]+/, '').replace(/[#?].*$/, '').replace(/^\/+|\/+$/g, '');
  const found = (await pages()).find((p) => p.url.replace(/\/$/, '') === (DOCS + path).replace(/\/$/, ''));
  if (!found) return `No page at ${path}. Use search_docs to find one, or read ${DOCS}/llms.txt for the list of pages.`;
  if (!path.startsWith('/api/')) return found.markdown;
  const spec = await api('/openapi.json', {}, { auth: false });
  const op = apiOperation(spec, path.slice('/api/'.length));
  return op ? `${found.markdown}\n\n## OpenAPI\n\n\`\`\`json\n${JSON.stringify(op, null, 2)}\n\`\`\`` : found.markdown;
}));

server.registerTool('list_slicers', {
  title: 'List slicers and releases',
  description: 'The slicer engine releases you can slice on. With an API key this is your organisation\'s allowed releases and the default each slicer uses (GET /v1/slicers); without one, every release (GET /v1/engines). Pass a release id to list_presets.',
  inputSchema: {},
  annotations: { readOnlyHint: true, openWorldHint: true },
}, tool(async () => (KEY ? api('/v1/slicers') : api('/v1/engines', {}, { auth: false }))));

server.registerTool('list_presets', {
  title: 'List printers, processes, filaments or plate types',
  description: 'Exact preset names from the catalogue of one engine release. List printers first; processes, filaments and plate types need a printer. Use the names exactly as returned.',
  inputSchema: {
    release: z.string().describe('Engine release id, such as "bambu-studio@02.09.01.70+02.09.00.74", from list_slicers'),
    kind: z.enum(['printers', 'processes', 'filaments', 'plate_types']),
    printer: z.string().optional().describe('Printer preset name; required for processes, filaments and plate_types'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, tool(async ({ release, kind, printer }) => {
  if (kind !== 'printers' && !printer) throw new Error(`Pass a printer to list ${kind}. List printers first.`);
  const q = printer ? `?printer=${encodeURIComponent(printer)}` : '';
  return api(`/v1/engines/${encodeURIComponent(release)}/${kind.replace('_', '-')}${q}`, {}, { auth: false });
}));

server.registerTool('slice_model', {
  title: 'Slice a 3D model',
  description: 'Slice a model on the real engine and return print time, filament grams and the price (when pricing rules are set). Give exactly one of file (a local .stl or .3mf path), url or model_id. Waits for the result by default. This is a real slice and counts toward the plan, except a repeat of the same file and settings, which is free.',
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
    supports: z.object({ enabled: z.boolean().optional(), type: z.string().optional(), build_plate_only: z.boolean().optional() }).optional(),
    overrides: z.record(z.string(), z.string()).optional().describe('Engine setting keys and values, as strings'),
    metadata: z.record(z.string(), z.unknown()).optional(),
    wait: z.boolean().default(true).describe('Wait up to 5 minutes for the result'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, tool(async ({ file, url, model_id, wait, ...settings }) => {
  needKey();
  if ([file, url, model_id].filter(Boolean).length !== 1) throw new Error('Give exactly one of file, url or model_id.');
  const request = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined));
  let slice;
  if (file) {
    const path = resolve(file);
    if (!['.stl', '.3mf'].includes(extname(path).toLowerCase())) throw new Error('The file must be .stl or .3mf.');
    const body = new FormData();
    body.append('file', await openAsBlob(path), basename(path));
    body.append('request', JSON.stringify(request));
    slice = await api('/v1/slices', { method: 'POST', body });
  } else {
    const model = url ? { source_url: url } : { id: model_id };
    slice = await api('/v1/slices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, model }) });
  }
  const deadline = Date.now() + 5 * 60_000;
  while (wait && !done(slice) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    slice = await api(`/v1/slices/${slice.id}`);
  }
  return done(slice) ? slice : { ...slice, note: `Still ${slice.status}. Check again with get_slice.` };
}));

server.registerTool('get_slice', {
  title: 'Get a slice',
  description: 'Read a slice by id: its status, and when it has finished, print time, filament, price or the error.',
  inputSchema: { id: z.string().describe('Slice id, such as "job_..."') },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, tool(async ({ id }) => { needKey(); return api(`/v1/slices/${encodeURIComponent(id)}`); }));

await server.connect(new StdioServerTransport());
