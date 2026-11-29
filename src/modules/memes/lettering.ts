import * as THREE from 'three';
import { F } from '../../core/fonts';

/* ============================================================================================
 * Manga SFX lettering, the way it is inked on a printed page: solid black ink with a thin paper-white
 * keyline, every glyph placed by hand — its own size, tilt and baseline, overlapping its neighbour,
 * the first stroke biggest — and an irregular, slightly ragged ink edge with uneven stroke weight.
 * No gradients, no glow, no bevel/extrusion, no colour ramps, no halftone. Katakana in Dela Gothic One
 * (OFL), Thai in Sarabun ExtraBold (OFL, looped). 'white' = white letters with a black keyline (the
 * other classic manga treatment); every other style name is plain black ink.
 *   sfxCanvas(text, style)  → canvas (cached)
 *   sfxTexture(text, style) → THREE.CanvasTexture (cached)
 * ========================================================================================== */

export type SfxStyle = 'menace' | 'impact' | 'gold' | 'blood' | 'ice' | 'pop' | 'thai' | 'white';

const FAMILY_JP = '"Dela Gothic One"';
let fontReady = false;
const waiters: (() => void)[] = [];
if (typeof document !== 'undefined' && (document as any).fonts) {
  (document as any).fonts.load(`80px ${FAMILY_JP}`, 'ゴドン').then(() => {
    fontReady = (document as any).fonts.check(`80px ${FAMILY_JP}`, 'ゴ');
    if (fontReady) { cvCache.clear(); for (const w of waiters.splice(0)) w(); }
  }).catch(() => { /* fallback faces still draw */ });
}
/** run fn once the manga font is available (immediately if it already is) */
export function whenFont(fn: () => void) { if (fontReady) fn(); else waiters.push(fn); }

const hasThai = (s: string) => /[฀-๿]/.test(s);
const cvCache = new Map<string, HTMLCanvasElement>();

function rngOf(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return () => { h = (Math.imul(h ^ (h >>> 15), 2246822519) + 0x9e3779b9) >>> 0; return h / 4294967296; };
}
function graphemes(s: string): string[] {
  const Seg = (Intl as any).Segmenter;
  if (Seg) return Array.from(new Seg('th', { granularity: 'grapheme' }).segment(s), (x: any) => x.segment as string);
  return Array.from(s);
}
/** cheap smooth value noise (for the ragged ink edge) */
function noise2(seed: number) {
  const h = (x: number, y: number) => { let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + seed; n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967296; };
  return (x: number, y: number) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a = h(xi, yi), b = h(xi + 1, yi), c = h(xi, yi + 1), d = h(xi + 1, yi + 1);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
}

/** Draw manga SFX text into a cached canvas. px = glyph size in canvas pixels. */
export function sfxCanvas(text: string, style: SfxStyle = 'impact', px = 160): HTMLCanvasElement {
  const key = text + '|' + style + '|' + px;
  const hit = cvCache.get(key);
  if (hit) return hit;
  const thai = hasThai(text);
  const white = style === 'white';
  const font = (size: number) => (thai ? `800 ${size}px "HP Sign", "Noto Sans Thai Looped"` : `${size}px ${F.jpDisplay}`);
  const rnd = rngOf(text + style);
  const segs = graphemes(text);
  const probe = document.createElement('canvas').getContext('2d')!;

  // ---- hand placement: size / tilt / baseline / overlap per glyph (first stroke biggest, then settling)
  interface G { ch: string; size: number; rot: number; dy: number; w: number; weight: number; x: number }
  const glyphs: G[] = [];
  let pen = 0;
  segs.forEach((ch, i) => {
    const punct = /[!?！？…・。、.~ー〜]/.test(ch);
    const lead = i === 0 && segs.length > 1 ? 1.14 : 1;
    const size = px * lead * (punct ? 0.8 : 0.92 + rnd() * 0.16);
    probe.font = font(size);
    const w = probe.measureText(ch).width;
    const rot = (rnd() - 0.5) * 0.22 - 0.05;
    const dy = (rnd() - 0.5) * px * 0.12 + (punct ? px * 0.06 : 0);
    const weight = px * (0.012 + rnd() * 0.05);          // uneven stroke weight (pen pressure)
    glyphs.push({ ch, size, rot, dy, w, weight, x: pen + w / 2 });
    pen += w * (thai ? 0.98 : 0.86);                      // katakana overlap like hand lettering
  });
  const key0 = Math.max(2, Math.round(px * (white ? 0.065 : 0.05)));   // keyline thickness
  const pad = Math.ceil(px * 0.28 + key0);
  const W = Math.ceil(pen + pad * 2 + px * 0.1), H = Math.ceil(px * (thai ? 1.7 : 1.45) + pad * 2);

  // ---- 1. ink mask
  const mask = document.createElement('canvas');
  mask.width = Math.max(8, W); mask.height = Math.max(8, H);
  const m = mask.getContext('2d', { willReadFrequently: true })!;
  m.textAlign = 'center'; m.textBaseline = 'middle'; m.lineJoin = 'round';
  m.fillStyle = '#000'; m.strokeStyle = '#000';
  const cy = H / 2 + (thai ? px * 0.05 : 0);
  for (const g of glyphs) {
    m.save();
    m.translate(pad + g.x, cy + g.dy);
    m.rotate(g.rot);
    m.transform(1, 0, -0.12, 1, 0, 0);                   // a hand-lettered lean
    m.font = font(g.size);
    m.lineWidth = g.weight; m.strokeText(g.ch, 0, 0);
    m.fillText(g.ch, 0, 0);
    m.restore();
  }
  // ragged edge: perturb the alpha threshold with low-frequency noise
  const img = m.getImageData(0, 0, mask.width, mask.height), d = img.data;
  const n1 = noise2(Math.floor(rnd() * 1e6)), sc = Math.max(2.2, px / 55);
  for (let y = 0, i = 3; y < mask.height; y++) for (let x = 0; x < mask.width; x++, i += 4) {
    const a = d[i];
    if (a === 0 || a === 255) continue;
    const v = a / 255 + (n1(x / sc, y / sc) - 0.5) * 0.7;
    d[i] = v > 0.5 ? 255 : 0;
  }
  m.putImageData(img, 0, 0);

  // ---- 2. keyline (mask dilated in the keyline colour) + ink on top
  const cv = document.createElement('canvas');
  cv.width = mask.width; cv.height = mask.height;
  const x = cv.getContext('2d')!;
  const tint = (col: string) => {
    const t = document.createElement('canvas'); t.width = mask.width; t.height = mask.height;
    const tx = t.getContext('2d')!; tx.drawImage(mask, 0, 0); tx.globalCompositeOperation = 'source-in'; tx.fillStyle = col; tx.fillRect(0, 0, t.width, t.height);
    return t;
  };
  const keyCol = white ? '#0b0b0b' : '#f7f4ec', inkCol = white ? '#f7f4ec' : '#0b0b0b';
  const keyT = tint(keyCol);
  const N = 16;
  for (let k = 0; k < N; k++) { const a = (k / N) * Math.PI * 2; x.drawImage(keyT, Math.cos(a) * key0, Math.sin(a) * key0); }
  x.drawImage(keyT, 0, 0);
  x.drawImage(tint(inkCol), 0, 0);
  if (fontReady || thai) cvCache.set(key, cv);
  return cv;
}

const texCache = new Map<string, THREE.CanvasTexture>();
export function sfxTexture(text: string, style: SfxStyle = 'impact', px = 160): THREE.CanvasTexture {
  const key = text + '|' + style + '|' + px + '|' + (fontReady ? 1 : 0);
  let t = texCache.get(key);
  if (t) return t;
  t = new THREE.CanvasTexture(sfxCanvas(text, style, px));
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  if (fontReady || hasThai(text)) texCache.set(key, t);
  return t;
}

/** aspect (w/h) of a cached SFX canvas */
export function sfxAspect(text: string, style: SfxStyle = 'impact', px = 160) {
  const c = sfxCanvas(text, style, px);
  return c.width / c.height;
}

const urlCache = new Map<string, string>();
export function sfxDataURL(text: string, style: SfxStyle = 'impact', px = 160): string {
  const key = text + '|' + style + '|' + px + '|' + (fontReady ? 1 : 0);
  let u = urlCache.get(key);
  if (u) return u;
  u = sfxCanvas(text, style, px).toDataURL('image/png');
  if (fontReady || hasThai(text)) urlCache.set(key, u);
  return u;
}
