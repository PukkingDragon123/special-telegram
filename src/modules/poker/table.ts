import * as THREE from 'three';
import { TABLE_Y } from '../intro/casino-set';
import { chipGeometry, CHIP_R, CHIP_H } from '../intro/casino-fx';
import { tex } from '../intro/util';
import { rankOf, suitOf, type Card } from './engine';

/* ============================================================================================
 * Poker table props: real card meshes (public-domain deck atlas deck52.jpg, one shared material
 * for both faces + one for the paper edge) and chip piles drawn by four InstancedMeshes in total
 * (one per chip colour), so the whole table costs ~6 draw calls and no new shader programs
 * (same MeshStandardMaterial + map as the casino's existing cards and chips).
 * ========================================================================================== */

export const CENTER = new THREE.Vector3(0, 0, -0.55);
export const SEATS = 5;
const CW = 0.063 * 1.15, CH = 0.088 * 1.15;
export const DEAL_FROM = new THREE.Vector3(0, TABLE_Y + 0.03, -0.66);
export const POT_AT = new THREE.Vector3(0, TABLE_Y, -0.18);
export const BOARD_Z = 0.08;

/** Seat i of 5 on the arc behind the rail: where the player stands and which way they face. */
export function seat(i: number) {
  // spread around the curved side of the half-moon table (the dealer has the flat side), close to the rail
  const a = Math.PI / 2 + 0.62 * Math.PI * (0.5 - i / (SEATS - 1));
  const dir = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
  const pos = CENTER.clone().addScaledVector(dir, 1.56);
  const yaw = Math.atan2(dir.x, dir.z);
  const right = new THREE.Vector3(dir.z, 0, -dir.x);
  const at = (d: number, side = 0, y = TABLE_Y) => CENTER.clone().addScaledVector(dir, d).addScaledVector(right, side).setY(y);
  return { pos, yaw, dir, right, at, cards: at(1.17), stack: at(1.19, 0.21), bet: at(0.9, 0.06) };
}

export function boardSpot(k: number) { return new THREE.Vector3((k - 2) * (CW + 0.012), TABLE_Y, BOARD_Z); }

// ------------------------------------------------------------------ cards

let cardMats: [THREE.Material, THREE.Material] | null = null;
let edgeGeo: THREE.BufferGeometry | null = null;
let backGeo: THREE.BufferGeometry | null = null;
const frontGeos = new Map<number, THREE.BufferGeometry>();

function cardShape() {
  const w = CW, h = CH, r = 0.0035;
  const sh = new THREE.Shape();
  sh.moveTo(-w / 2 + r, -h / 2); sh.lineTo(w / 2 - r, -h / 2); sh.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
  sh.lineTo(w / 2, h / 2 - r); sh.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2); sh.lineTo(-w / 2 + r, h / 2);
  sh.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r); sh.lineTo(-w / 2, -h / 2 + r); sh.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2);
  return sh;
}

/** atlas: 2048×1024, cells 146×212, column = rank (13 = back), row = suit */
function faceGeo(col: number, row: number, mirror: boolean) {
  const sh = cardShape();
  const f = new THREE.ShapeGeometry(sh, 3);
  const p = f.getAttribute('position') as THREE.BufferAttribute, uv = f.getAttribute('uv') as THREE.BufferAttribute;
  const u0 = (col * 146 + 1.5) / 2048, u1 = ((col + 1) * 146 - 1.5) / 2048;
  const v1 = 1 - (row * 212 + 1.5) / 1024, v0 = 1 - ((row + 1) * 212 - 1.5) / 1024;
  for (let i = 0; i < uv.count; i++) {
    let x = (p.getX(i) + CW / 2) / CW;
    if (mirror) x = 1 - x;
    uv.setXY(i, u0 + (u1 - u0) * x, v0 + (v1 - v0) * ((p.getY(i) + CH / 2) / CH));
  }
  return f;
}

function mats() {
  if (!cardMats) {
    const atlas = tex('deck52.jpg', { wrap: false });
    atlas.anisotropy = 8;
    // paper white blew out under the casino's table spot: same tint as the old cards
    cardMats = [new THREE.MeshStandardMaterial({ map: atlas, roughness: 0.6, color: 0xb4afa6 }), new THREE.MeshStandardMaterial({ color: 0xf4f1ea, roughness: 0.6 })];
  }
  return cardMats;
}

export class CardMesh extends THREE.Group {
  /** shown position (eases to goal), target position and facing (yaw) on the felt */
  readonly cur = new THREE.Vector3();
  readonly goal = new THREE.Vector3();
  yaw = 0;
  faceUp = false;
  /** 0..1 flip progress shown (moves toward faceUp at flipSpeed per second) */
  flip = 0;
  flipSpeed = 4;
  /** hero hole card index (0/1) — posed by the peek logic instead of the felt goal */
  heroK = -1;
  constructor(public card: Card) {
    super();
    const [m, edgeM] = mats();
    if (!hidden) hidden = new THREE.MeshBasicMaterial({ visible: false });
    const t = 0.0004;
    let fg = frontGeos.get(card);
    if (!fg) { fg = faceGeo(rankOf(card), suitOf(card), false).rotateX(-Math.PI / 2); frontGeos.set(card, fg); }
    if (!backGeo) backGeo = faceGeo(13, 0, true).rotateX(Math.PI / 2);
    if (!edgeGeo) { edgeGeo = new THREE.ExtrudeGeometry(cardShape(), { depth: t, bevelEnabled: false, curveSegments: 3 }); edgeGeo.rotateX(-Math.PI / 2).translate(0, -t / 2, 0); }
    const front = new THREE.Mesh(fg, m); front.position.y = t / 2 + 0.00003;
    const back = new THREE.Mesh(backGeo, m); back.position.y = -t / 2 - 0.00003;
    const edge = new THREE.Mesh(edgeGeo, [hidden, edgeM]);
    front.castShadow = back.castShadow = true;
    this.add(front, back, edge);
  }

  /** ease toward the felt goal, flip with a little hop */
  step(dt: number) {
    this.cur.lerp(this.goal, 1 - Math.exp(-dt * 9));
    const d = this.cur.distanceTo(this.goal);
    const want = this.faceUp ? 1 : 0;
    this.flip += Math.sign(want - this.flip) * Math.min(Math.abs(want - this.flip), dt * this.flipSpeed);
    const f = this.flip * this.flip * (3 - 2 * this.flip);
    this.position.copy(this.cur);
    this.position.y += Math.min(0.08, d * 0.3) + Math.sin(Math.PI * f) * 0.05;
    this.quaternion.setFromEuler(_eu.set(0, this.yaw, Math.PI * (1 - f)));
  }
}
let hidden: THREE.Material | null = null;
const _eu = new THREE.Euler();

// ------------------------------------------------------------------ chips

/** chip colours (cells of chips.jpg) and their values */
const DENOM = [1000, 500, 100, 25];
const CELL = [3, 2, 1, 0];
const PER_COL = 16;

export interface Pile { pos: THREE.Vector3; amount: number; visible: boolean; seed: number }

export class ChipField {
  readonly group = new THREE.Group();
  private ims: THREE.InstancedMesh[] = [];
  piles: Pile[] = [];
  dirty = true;
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion(); private p = new THREE.Vector3(); private s = new THREE.Vector3(1, 1, 1);
  private mat: THREE.MeshStandardMaterial;

  constructor() {
    this.mat = new THREE.MeshStandardMaterial({ map: tex('chips.jpg'), roughness: 0.45, metalness: 0.0 });
    for (let k = 0; k < 4; k++) {
      const im = new THREE.InstancedMesh(chipGeometry(CELL[k]), this.mat, 260);
      im.count = 0; im.castShadow = true; im.receiveShadow = true; im.frustumCulled = false;
      this.ims.push(im); this.group.add(im);
    }
  }

  pile(pos: THREE.Vector3, amount = 0): Pile {
    const p = { pos: pos.clone(), amount, visible: true, seed: this.piles.length * 7.31 };
    this.piles.push(p); this.dirty = true;
    return p;
  }

  /** rebuild instance matrices (only when something changed or moved) */
  sync() {
    if (!this.dirty) return;
    this.dirty = false;
    const n = [0, 0, 0, 0];
    for (const pl of this.piles) {
      if (!pl.visible || pl.amount <= 0) continue;
      let rest = Math.round(pl.amount);
      let col = 0;
      for (let k = 0; k < 4; k++) {
        let cnt = Math.floor(rest / DENOM[k]);
        if (k === 3 && rest > 0) cnt = Math.max(cnt, 1);
        rest -= cnt * DENOM[k];
        cnt = Math.min(cnt, 40);
        while (cnt > 0) {
          const h = Math.min(PER_COL, cnt);
          cnt -= h;
          // columns in a little cluster around the pile centre
          const ox = ((col % 3) - 1) * CHIP_R * 2.1, oz = (Math.floor(col / 3) - 0.5) * CHIP_R * 2.1;
          col++;
          for (let j = 0; j < h; j++) {
            if (n[k] >= 260) break;
            const jit = Math.sin(pl.seed + col * 3.1 + j * 1.7) * 0.0012;
            this.q.setFromAxisAngle(_up, pl.seed + j * 2.3 + col);
            this.ims[k].setMatrixAt(n[k]++, this.m.compose(this.p.set(pl.pos.x + ox + jit, pl.pos.y + CHIP_H * (j + 0.5), pl.pos.z + oz - jit), this.q, this.s));
          }
        }
      }
    }
    for (let k = 0; k < 4; k++) { this.ims[k].count = n[k]; this.ims[k].instanceMatrix.needsUpdate = true; }
  }

  dispose() {
    for (const im of this.ims) { im.geometry.dispose(); im.dispose(); }
    this.mat.dispose();
    this.group.removeFromParent();
  }
}
const _up = new THREE.Vector3(0, 1, 0);

/** A pile of chips sliding between two spots (bets going in, the pot raked to the winner). */
export class ChipSlide {
  t = 0;
  constructor(public pile: Pile, public from: THREE.Vector3, public to: THREE.Vector3, public dur: number, public onEnd?: () => void) {}
  update(dt: number, field: ChipField) {
    this.t = Math.min(1, this.t + dt / this.dur);
    const k = this.t * this.t * (3 - 2 * this.t);
    this.pile.pos.lerpVectors(this.from, this.to, k);
    this.pile.pos.y += Math.sin(Math.PI * k) * 0.035;
    field.dirty = true;
    if (this.t >= 1) { this.onEnd?.(); return false; }
    return true;
  }
}

export function disposeCardShared() {
  for (const g of frontGeos.values()) g.dispose();
  frontGeos.clear();
  backGeo?.dispose(); backGeo = null;
  edgeGeo?.dispose(); edgeGeo = null;
  if (cardMats) { for (const m of cardMats) m.dispose(); cardMats = null; }
  hidden?.dispose(); hidden = null;
}
