// Pure helpers, kept apart from the server so test.js can import them.

const STOP = new Set('a an and are as at be by can do does for from how i in is it me my of on or the to what when where which who why with you your'.split(' '));
// Words people use for what the docs call something else.
const SYNONYMS = { profile: 'preset', profiles: 'presets', webhook: 'callback', webhooks: 'callbacks', cost: 'price', quote: 'price', material: 'filament', materials: 'filaments', settings: 'preset' };
// Shopify app pages are for shop owners, not developers: they only win when nothing else matches.
const weight = (url) => (url.includes('/shopify') ? 0.2 : 1);

export function searchPages(all, query, limit = 5) {
  const terms = query.toLowerCase().split(/[^\p{L}\p{N}_./-]+/u).filter((t) => t.length > 1 && !STOP.has(t))
    .flatMap((t) => (SYNONYMS[t] ? [t, SYNONYMS[t]] : [t]));
  if (!terms.length) return [];
  const count = (text, t) => text.split(t).length - 1;
  return all
    .map((p) => {
      const title = p.title.toLowerCase(), desc = p.description.toLowerCase(), body = p.markdown.toLowerCase();
      const hit = terms.filter((t) => body.includes(t) || title.includes(t));
      const score = terms.reduce((s, t) => s + count(title, t) * 8 + count(desc, t) * 3 + Math.min(count(body, t), 10), 0) * hit.length * weight(p.url);
      const lines = p.markdown.split('\n').filter((l) => l.trim() && !l.startsWith('# '));
      const best = lines.map((l) => [terms.filter((t) => l.toLowerCase().includes(t)).length, l]).sort((a, b) => b[0] - a[0])[0];
      return { score, url: p.url, title: p.title, description: p.description, excerpt: best?.[0] ? best[1].trim().slice(0, 300) : undefined };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score, ...r }) => r);
}

// /api/post-slices-id style docs slugs, derived the same way the docs site names its API pages.
const opSlug = (method, path) => `${method}-${path.replace(/^\/v1\//, '').replace(/[{}]/g, '').replace(/\//g, '-')}`;

export function apiOperation(spec, slug) {
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(ops)) {
      if (opSlug(method, path) !== slug) continue;
      const schemas = {};
      const walk = (node) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== 'object') return;
        const ref = typeof node.$ref === 'string' && node.$ref.match(/^#\/components\/schemas\/(.+)$/)?.[1];
        if (ref && !schemas[ref]) { schemas[ref] = spec.components.schemas[ref]; walk(schemas[ref]); }
        Object.values(node).forEach(walk);
      };
      walk(op);
      return { method: method.toUpperCase(), path, ...op, schemas };
    }
  }
}
