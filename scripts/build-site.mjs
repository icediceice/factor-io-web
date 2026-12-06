#!/usr/bin/env node
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, routes, routePath, outputPath } from '../site/config.mjs';
import { films, filmFile, filmPoster, platformMedia, platformFile, work, workFile } from '../site/media.mjs';
import { renderPage, esc, safeHref } from '../site/templates.mjs';
import { renderLight } from '../site/light-presentation.mjs';
import { renderLightSales } from '../site/light-sales-deck.mjs';
export const ROOT = fileURLToPath(new URL('..', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
export const assetNames = ['site.css', 'site.js', 'favicon.svg', 'line-qr.jpg'];

const VALID_KINDS = [
  'statement', 'cards', 'ledger', 'exceptions', 'founder',
  'architecture', 'routes', 'process', 'demo', 'contact', 'work',
  'metrics', 'comparison', 'bento', 'nvidia-stack', 'sizing', 'resources',
];

export function assertParity(a, b, path = 'content') {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) throw new Error(`Translation array mismatch: ${path}`);
    a.forEach((v, i) => assertParity(v, b[i], `${path}[${i}]`));
  } else if (a && typeof a === 'object') {
    if (!b || typeof b !== 'object' || JSON.stringify(Object.keys(a).sort()) !== JSON.stringify(Object.keys(b).sort())) throw new Error(`Translation keys mismatch: ${path}`);
    Object.keys(a).forEach(k => assertParity(a[k], b[k], `${path}.${k}`));
  } else if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) {
    throw new Error(`Missing translated text: ${path}`);
  } else if (/\.(id|kind|film|variant|visual|href|style)$/.test(path) && a !== b) throw new Error(`Translation structural mismatch: ${path}`);
}

// Every platform visual, film, and studio-work item named by content must have its media on
// disk, so a missing render or screenshot fails the build instead of shipping a broken frame.
async function assertMedia(c) {
  const exists = path => stat(resolve(ROOT, path.slice(1))).then(s => s.isFile(), () => false);
  const need = Object.values(platformMedia).map(m => platformFile(m.file));
  const filmIds = Object.values(c.pages).flatMap(page => [page.film, ...page.sections.map(s => s.film)]).filter(Boolean);
  for (const id of filmIds) {
    if (!films[id] || c.films[id]?.chapters.length !== films[id].chapters.length) throw new Error(`Film ${id} is not declared in site/media.mjs with matching chapters`);
    need.push(filmFile(id, c.locale), filmPoster(id, c.locale));
  }
  for (const page of Object.values(c.pages)) {
    if (page.visual && !platformMedia[page.visual]) throw new Error(`Unknown hero visual ${page.visual}`);
    for (const s of page.sections) {
      if (s.visual && !platformMedia[s.visual]) throw new Error(`Unknown section visual ${s.visual}`);
      if (s.kind !== 'work') continue;
      if (!['strip', 'full'].includes(s.variant)) throw new Error(`Unknown work variant ${s.variant}`);
      for (const item of s.items) {
        const m = work[item.id];
        if (!m || item.shots.length < (s.variant === 'strip' ? 1 : m.shots.length)) throw new Error(`Work item ${item.id} has no media or too few shot descriptions`);
        need.push(...m.shots.map(shot => workFile(shot.file)), ...(m.promo ? [workFile(m.promo.file), workFile(m.promo.poster)] : []));
      }
    }
  }
  for (const path of need) if (!(await exists(path))) throw new Error(`Missing media ${path}`);
}

export async function loadContent() {
  const content = {};
  for (const locale of Object.keys(config.locales)) {
    const c = JSON.parse(await readFile(resolve(ROOT, `content/${locale}/site.json`), 'utf8'));
    if (c.locale !== locale || !/^\d{4}-\d{2}-\d{2}$/.test(c.updated)) throw new Error(`Invalid locale/date: ${locale}`);
    if (JSON.stringify(Object.keys(c.pages)) !== JSON.stringify(routes)) throw new Error(`Route mismatch: ${locale}`);
    for (const page of Object.values(c.pages)) {
      const ids = page.sections.map(s => s.id);
      if (new Set(ids).size !== ids.length || ids.some(id => !/^[a-z][a-z0-9-]*$/.test(id))) throw new Error('Invalid section ids');
      for (const s of page.sections) {
        if (!VALID_KINDS.includes(s.kind)) throw new Error(`Unknown section kind ${s.kind}`);
        if (s.kind === 'resources') {
          for (const item of s.items ?? []) safeHref(item.href.replace(/\{locale\}/g, locale));
          for (const item of s.secondary?.links ?? []) safeHref(item.href.replace(/\{locale\}/g, locale));
        }
      }
    }
    await assertMedia(c);
    content[locale] = c;
  }
  assertParity(content.en, content.th);
  return content;
}

export function renderSitemap(content) {
  const entries = config.legacyUrls.map(row => ({ ...row }));
  for (const [locale, meta] of Object.entries(config.locales)) {
    if (meta.indexable) for (const page of routes) entries.push({ path: routePath(locale, page), updated: content[locale].updated });
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.map(row => `  <url><loc>${esc(config.origin + row.path)}</loc><lastmod>${row.updated}</lastmod></url>`).join('\n')}\n</urlset>\n`;
}

export async function generate() {
  const content = await loadContent(), assets = {};
  for (const name of assetNames) assets[name] = hash(await readFile(resolve(ROOT, 'assets', name))).slice(0, 12);
  const output = new Map();
  output.set('index.html', renderPage(content.en, 'home', assets));
  output.set('light.html', renderLight());
  output.set('light-sales.html', renderLightSales());
  for (const locale of Object.keys(config.locales)) for (const page of routes) output.set(outputPath(locale, page), renderPage(content[locale], page, assets));
  output.set('sitemap.xml', renderSitemap(content));
  return output;
}

export function samePreviewBytes(path, expected, received) {
  if (expected.equals(received)) return true;
  if (!(path.endsWith('/') || path.endsWith('.html'))) return false;
  // The only permitted edge transformation is removal of our two opt-out markers.
  // Never strip injected scripts, email rewrites, whitespace or arbitrary comments.
  const withoutMarkers = Buffer.from(expected.toString('utf8').replace(/<!--\/?email_off-->/g, ''));
  return withoutMarkers.equals(received);
}

// Platform visuals, films, posters, studio-work media and self-hosted fonts ship beside
// the pages, so the live check fetches them too.
export async function publishedMedia() {
  const css = await readFile(resolve(ROOT, 'assets', 'site.css'), 'utf8');
  const fonts = [...css.matchAll(/url\((\/assets\/fonts\/[^)]+)\)/g)].map(match => match[1]);
  const platformPaths = Object.values(platformMedia).map(m => platformFile(m.file));
  const filmPaths = Object.keys(films).flatMap(id => Object.keys(config.locales).flatMap(locale => [filmFile(id, locale), filmPoster(id, locale)]));
  const workPaths = Object.values(work).flatMap(m => [...m.shots.map(shot => workFile(shot.file)), ...(m.promo ? [workFile(m.promo.file), workFile(m.promo.poster)] : [])]);
  return [...new Set([...platformPaths, ...filmPaths, ...workPaths, ...fonts])];
}

export async function publishedStoryBundle() {
  const raw = await readFile(resolve(ROOT, 'light-ops-story/bundle-manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);
  const entries = [['/light-ops-story/bundle-manifest.json', Buffer.from(raw, 'utf8')]];
  for (const item of manifest.files) {
    const urlPath = item.path === 'index.html' ? '/light-ops-story/' : `/light-ops-story/${item.path}`;
    const bytes = await readFile(resolve(ROOT, 'light-ops-story', item.path));
    if (bytes.length !== item.bytes || hash(bytes) !== item.sha256) {
      throw new Error(`Story bundle manifest mismatch on ${item.path}; run node tools/sync_site.mjs`);
    }
    entries.push([urlPath, bytes]);
  }
  return entries;
}

export async function checkPreview(origin, output) {
  const base = new URL(origin);
  if (!['http:', 'https:'].includes(base.protocol) || base.pathname !== '/' || base.search || base.hash || base.username || base.password) throw new Error('Preview must be a plain HTTP(S) origin');
  const expected = new Map([...output].map(([path, text]) => [path.endsWith('index.html') ? `/${path.slice(0, -10)}` : `/${path}`, Buffer.from(text)]));
  for (const name of assetNames) expected.set(`/assets/${name}`, await readFile(resolve(ROOT, 'assets', name)));
  for (const path of ['light-tools.html', 'privacy.html', 'terms.html', 'tco-calculator.html', 'tco-assistant.html', 'light-ops-brief.html']) expected.set(`/${path}`, await readFile(resolve(ROOT, path)));
  for (const path of await publishedMedia()) expected.set(path, await readFile(resolve(ROOT, path.slice(1))));
  for (const [path, bytes] of await publishedStoryBundle()) expected.set(path, bytes);
  let markerRemovals = 0;
  const results = await Promise.all([...expected].map(async ([path, bytes]) => {
    try {
      const response = await fetch(new URL(`${path}?rev=${hash(bytes).slice(0, 12)}`, base), { signal: AbortSignal.timeout(10000), cache: 'no-store' });
      if (!response.ok) return `${path}: HTTP ${response.status}`;
      const received = Buffer.from(await response.arrayBuffer());
      if (bytes.equals(received)) return null;
      if (samePreviewBytes(path, bytes, received)) { markerRemovals++; return null; }
      let offset = 0;
      while (offset < Math.min(bytes.length, received.length) && bytes[offset] === received[offset]) offset++;
      return `${path}: byte mismatch at ${offset} (expected ${bytes.length}, received ${received.length}); received excerpt ${JSON.stringify(received.subarray(Math.max(0, offset - 40), offset + 150).toString('utf8'))}`;
    } catch (error) { return `${path}: ${error.message}`; }
  }));
  const failures = results.filter(Boolean);
  if (failures.length) throw new Error(`Preview does not match checkout:\n${failures.join('\n')}`);
  console.log(`Preview verified: ${expected.size} routes/assets at ${base.origin}; ${markerRemovals} HTML responses differ only by removed email_off markers, all other bytes exact.`);
}

async function main(args) {
  const output = await generate();
  if (args[0] === '--check-preview' && args.length === 2) return checkPreview(args[1], output);
  if (args.length && !(args.length === 1 && args[0] === '--check')) throw new Error('Usage: node scripts/build-site.mjs [--check | --check-preview <origin>]');
  for (const [path, text] of output) {
    const destination = resolve(ROOT, path);
    if (args[0] === '--check') {
      const current = await readFile(destination, 'utf8').catch(() => null);
      if (current !== text) throw new Error(`Generated output drift: ${path}; run node scripts/build-site.mjs`);
    } else {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, text);
    }
  }
  console.log(`${args[0] === '--check' ? 'Verified' : 'Generated'} ${output.size} static outputs; EN/TH parity valid.`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
