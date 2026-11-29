// Wall posters → public/assets/gen/posters/*.webp + manifest.json
//   node scripts/posters.mjs [id,id,…]
// Photo-led, laid out like real Thai printed bills (fight cards, luk thung banners, shop notices, movie one-sheets):
// real CC0 / public-domain / CC-BY(-SA/-NC) photographs (credits: references/credits/posters.md), flat colour blocks,
// plain type only — Sarabun ExtraBold / Bold (headlines), IBM Plex Sans Thai Looped (body), Taviraj Black (the movie
// title). No outlines, glows, gradients, halftone, grunge or other effects; no real brands, no celebrities.
// Composited on a 2D canvas in a headless Chromium (no game boot, no WebGL), encoded with sharp.
import { createRequire } from 'node:module';
import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright'); // the machine-wide Playwright (not a project dependency)

const only = (process.argv[2] || '').split(',').filter(Boolean);
const root = path.resolve('.');
const SRC = path.join(root, 'scripts/posters-src');
const outDir = path.join(root, 'public/assets/gen/posters');
fs.mkdirSync(outDir, { recursive: true });

const dataURL = (file) => {
  const ext = path.extname(file).slice(1).toLowerCase();
  const mime = ext === 'woff2' ? 'font/woff2' : ext === 'png' ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
};
const font = (fam, file, weight, range) => `@font-face{font-family:"${fam}";src:url(${dataURL(file)}) format("woff2");font-weight:${weight};${range ? `unicode-range:${range};` : ''}}`;
const THAI = 'U+0E01-0E5B, U+200C-200D, U+25CC';
const LATIN = 'U+0000-00FF, U+2000-206F, U+20AC, U+2122, U+2212';
const F = path.join(root, 'public/assets/fonts');
const css = [
  font('Sarabun', path.join(F, 'Sarabun-Thai-800.woff2'), 800, THAI), font('Sarabun', path.join(F, 'Sarabun-Latin-800.woff2'), 800, LATIN),
  font('Sarabun', path.join(F, 'Sarabun-Thai-700.woff2'), 700, THAI), font('Sarabun', path.join(F, 'Sarabun-Latin-700.woff2'), 700, LATIN),
  font('Plex', path.join(SRC, 'fonts/PlexLooped-Thai-400.woff2'), 400, THAI), font('Plex', path.join(SRC, 'fonts/PlexLooped-Latin-400.woff2'), 400, LATIN),
  font('Plex', path.join(SRC, 'fonts/PlexLooped-Thai-600.woff2'), 600, THAI), font('Plex', path.join(SRC, 'fonts/PlexLooped-Latin-600.woff2'), 600, LATIN),
  font('Taviraj', path.join(F, 'Taviraj-Black.woff2'), 900),
].join('\n');

// photos (scripts/posters-src/photos/*.jpg) handed to the page as data URLs
const photoDir = path.join(SRC, 'photos');
const photos = {};
for (const f of fs.readdirSync(photoDir)) if (/\.(jpe?g|png)$/i.test(f)) photos[f.replace(/\.\w+$/, '')] = dataURL(path.join(photoDir, f));

const W = 900, H = 1272; // A-series (0.708)
const layouts = fs.readFileSync(path.join(SRC, 'layouts.js'), 'utf8');

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
  page.on('console', (m) => console.log('[page]', m.text().slice(0, 300)));
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body></body></html>`);
  await page.evaluate(async () => {
    const tries = ['800 40px Sarabun', '700 40px Sarabun', '400 40px Plex', '600 40px Plex', '900 40px Taviraj'];
    for (const t of tries) { await document.fonts.load(t, 'กขค ABC'); await document.fonts.load(t, 'ABC 123'); }
  });
  const list = await page.evaluate(async ({ layouts, photos, W, H, only }) => {
    const imgs = {};
    await Promise.all(Object.entries(photos).map(([k, u]) => new Promise((res) => { const i = new Image(); i.onload = () => { imgs[k] = i; res(); }; i.onerror = () => res(); i.src = u; })));
    const POSTERS = new Function('imgs', 'W', 'H', layouts + '\nreturn POSTERS;')(imgs, W, H);
    const out = [];
    for (const p of POSTERS) {
      if (only.length && !only.includes(p.id)) continue;
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const g = c.getContext('2d');
      g.textBaseline = 'alphabetic';
      p.draw(g);
      out.push({ id: p.id, cat: p.cat, url: c.toDataURL('image/png') });
    }
    return out;
  }, { layouts, photos, W, H, only });
  const manPath = path.join(outDir, 'manifest.json');
  const keep = only.length && fs.existsSync(manPath) ? JSON.parse(fs.readFileSync(manPath, 'utf8')).items.filter((it) => !only.includes(it.id)) : [];
  if (!only.length) for (const f of fs.readdirSync(outDir)) if (f.endsWith('.webp')) fs.rmSync(path.join(outDir, f));
  const items = [...keep];
  for (const p of list) {
    const buf = Buffer.from(p.url.split(',')[1], 'base64');
    const file = p.id + '.webp';
    await sharp(buf).resize(720).webp({ quality: 86, effort: 5 }).toFile(path.join(outDir, file));
    items.push({ id: p.id, file, cat: p.cat, aspect: +(W / H).toFixed(4) });
    console.log('wrote', file);
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  fs.writeFileSync(manPath, JSON.stringify({ items }, null, 1));
} finally {
  await browser.close();
}
