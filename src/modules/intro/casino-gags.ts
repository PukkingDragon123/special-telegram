import * as THREE from 'three';
import { F } from '../../core/fonts';
import { weatherSign } from '../world/signfx';
import { Assets } from '../../core/assets';

/* ============================================================================================
 * Casino set gags (homage only — original names, no real people, no copied characters):
 *  - printed photo posters on the walls (baccarat PSA, muay thai night, a house-rules notice with
 *    "no dramatic posing", a fight card) and a cocktail menu of puns
 *  - a long dark coat tail for the background "menacing" guy (attached to his hips by casino.ts)
 * All printed/matte (no glowing text).
 * ========================================================================================== */

type Draw = (x: CanvasRenderingContext2D, w: number, h: number) => void;

function canvasMat(w: number, h: number, draw: Draw, rough = 0.75) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  draw(cv.getContext('2d')!, w, h);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return { mat: new THREE.MeshStandardMaterial({ map: t, roughness: rough, metalness: 0 }), cv, tex: t };
}

/** a framed print: canvas picture + thin dark frame, origin at the picture centre, facing +z */
let posterSeed = 11;
function framed(wm: number, hm: number, px: number, draw: Draw, frameCol = 0x1c1410) {
  const g = new THREE.Group();
  const seed = posterSeed++;
  const { mat } = canvasMat(px, Math.round((px * hm) / wm), (x, w, h) => { draw(x, w, h); weatherSign(x, w, h, { seed, surface: 'paper', wear: 0.35 }); });
  const pic = new THREE.Mesh(new THREE.PlaneGeometry(wm, hm), mat);
  pic.position.z = 0.012;
  const fr = new THREE.Mesh(new THREE.BoxGeometry(wm + 0.06, hm + 0.06, 0.02), new THREE.MeshStandardMaterial({ color: frameCol, roughness: 0.5, metalness: 0.3 }));
  g.add(fr, pic);
  return g;
}

/** a framed print of a pre-rendered poster (public/assets/gen/posters, made by scripts/posters.mjs) */
function framedPoster(wm: number, hm: number, id: string, frameCol = 0x1c1410) {
  const g = new THREE.Group();
  const map = Assets.texture(`gen/posters/${id}.webp`, { srgb: true, wrap: false });
  const pic = new THREE.Mesh(new THREE.PlaneGeometry(wm, hm), new THREE.MeshStandardMaterial({ map, roughness: 0.6, metalness: 0 }));
  pic.position.z = 0.012;
  const fr = new THREE.Mesh(new THREE.BoxGeometry(wm + 0.06, hm + 0.06, 0.02), new THREE.MeshStandardMaterial({ color: frameCol, roughness: 0.5, metalness: 0.3 }));
  g.add(fr, pic);
  return g;
}

const center = (x: CanvasRenderingContext2D, s: string, y: number, w: number, font: string, fill: string, stroke?: string, lw = 0) => {
  x.font = font; x.textAlign = 'center'; x.textBaseline = 'middle';
  if (stroke && lw) { x.lineWidth = lw; x.strokeStyle = stroke; x.lineJoin = 'round'; x.strokeText(s, w / 2, y); }
  x.fillStyle = fill; x.fillText(s, w / 2, y);
};

export interface GagSet { root: THREE.Group; update(t: number): void; dispose(): void }


export function buildCasinoGags(): GagSet {
  const root = new THREE.Group();
  root.name = 'casino-gags';
  const H = 5.2, Z1 = 10, X0 = -14;

  // ---- south wall (behind the players), facing the room (-z)
  const southWall = (o: THREE.Object3D, x: number, y: number) => { o.scale.setScalar(1.35); o.position.set(x, y, Z1 - 0.05); o.rotation.y = Math.PI; root.add(o); };

  // printed photo posters (scripts/posters.mjs): baccarat PSA, muay thai on the big screen, the house-rules notice, a fight card
  southWall(framedPoster(1.1, 1.1 * 904 / 640, 'casino_baccarat'), -9.5, 2.5);
  southWall(framedPoster(1.15, 1.15 * 904 / 640, 'casino_muaytv'), -5.4, 2.55);
  southWall(framedPoster(0.86, 0.86 * 904 / 640, 'casino_notice', 0x3a2a1a), 5.6, 2.45);
  southWall(framedPoster(0.72, 0.72 * 904 / 640, 'fight_night', 0x4a3420), 8.2, 2.45);

  // 5) cocktail menu of puns on the west wall above the slot banks
  {
    const m = framed(1.5, 0.9, 512, (x, w, h) => {
      x.fillStyle = '#121a14'; x.fillRect(0, 0, w, h);
      center(x, 'ค็อกเทลประจำบ่อน', 40, w, `800 34px ${F.sign}`, '#f2e2b0');
      const items = [['หมดตัว ออน เดอะ ร็อค', '199.-'], ['บลูส์หนี้บัตรเครดิต', '249.-'], ['มาร์การิต้า ตีสาม', '159.-'], ['เบียร์ยืนท่าเท่', '129.-']];
      items.forEach(([n, p], i) => {
        x.font = `600 22px ${F.ui}`; x.fillStyle = '#f2ead8'; x.textAlign = 'left'; x.fillText(n, 30, 100 + i * 52);
        x.textAlign = 'right'; x.fillStyle = '#e8c070'; x.fillText(p, w - 30, 100 + i * 52);
      });
    }, 0x3a2a16);
    m.position.set(X0 + 0.04, 3.55, -2.4);
    m.rotation.y = Math.PI / 2;
    root.add(m);
  }

  return {
    root,
    update(_t: number) { /* static set */ },
    dispose() { root.traverse((o: any) => { if (o.isMesh) { o.geometry?.dispose?.(); const mm = o.material; if (mm?.map) mm.map.dispose(); mm?.dispose?.(); } }); },
  };
}

/** Long dark coat skirt for the background "menacing" guy: open at the front, flared, attached at the hips. */
export function coatTail(color = 0x1b1d26): THREE.Mesh {
  const geo = new THREE.CylinderGeometry(0.2, 0.33, 0.78, 22, 3, true, Math.PI * 0.22, Math.PI * 1.56);
  geo.translate(0, -0.39, 0);
  // slight flare + a soft fold ripple
  const p = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i), y = p.getY(i);
    const a = Math.atan2(z, x), k = -y / 0.78;
    const r = 1 + Math.sin(a * 7) * 0.035 * k;
    p.setXYZ(i, x * r, y, z * r);
  }
  geo.computeVertexNormals();
  const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.78, side: THREE.DoubleSide }));
  m.castShadow = true;
  return m;
}
