import * as THREE from 'three';
import type { Quality } from './postfx';
import { simplifyGeometry, triCount } from './simplify';

/* ============================================================================================
 * Scene-wide render hygiene, run on the world scene after it is built and again every few seconds
 * (late-streamed props, spawned views). Cheap (one traversal).
 *  - tiny shadow casters stop casting: below the sun-shadow texel size (~3–6 cm) their shadow is a smudge, but
 *    every one is a draw call (often hundreds of thousands of triangles) in the shadow pass
 *  - transparent double-sided materials render in ONE pass (three draws them twice: back faces, then front)
 * Objects can opt out with userData.keepShadow = true.
 * ========================================================================================== */

const MIN_R: Record<Quality, number> = { low: 0.6, medium: 0.32, high: 0.2, ultra: 0.12 };
const _s = new THREE.Sphere();
const _v = new THREE.Vector3();
const seenMat = new WeakSet<THREE.Material>();

export function optimizeScene(scene: THREE.Object3D, q: Quality) {
  const minR = MIN_R[q] ?? 0.3;
  let casters = 0, dropped = 0, single = 0;
  scene.traverse((o: any) => {
    if (!o.isMesh && !o.isInstancedMesh) return;
    const mats: THREE.Material[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || seenMat.has(m)) continue;
      seenMat.add(m);
      if (m.transparent && m.side === THREE.DoubleSide && !(m as any).forceSinglePass) { (m as any).forceSinglePass = true; single++; }
    }
    if (!o.castShadow || o.isSkinnedMesh || o.userData?.keepShadow) return;
    casters++;
    const g = o.geometry as THREE.BufferGeometry | undefined;
    if (!g) return;
    if (!g.boundingSphere) g.computeBoundingSphere();
    if (!g.boundingSphere) return;
    o.getWorldScale(_v);
    const r = g.boundingSphere.radius * Math.max(_v.x, _v.y, _v.z);
    if (r < minR) { o.castShadow = false; dropped++; }
  });
  return { casters, dropped, single };
}

/* --------------------------------------------------------------------------------------------
 * Small-feature culling (screen-size LOD): a mesh whose bounding sphere covers fewer than a few pixels is
 * skipped — in the main pass AND the shadow pass (both test the camera's layers). Clutter detail (bottles,
 * shrine offerings, cardboard, signs' bolts…) 40 m away was hundreds of draw calls of sub-pixel triangles.
 * It works on layer 0 only, so an object a module hides / shows with .visible keeps doing so.
 * ------------------------------------------------------------------------------------------ */
// r/d ≈ radius on screen: at 720p / 70° fov, 0.007 ≈ 3.5 px (a 7-px dot; with the fog it simply stops being drawn)
const RATIO: Record<Quality, number> = { low: 0.02, medium: 0.0085, high: 0.0048, ultra: 0.0032 };   // low: anything under ~20 px goes

class SmallCuller {
  private list: THREE.Mesh[] = [];
  private culled = new WeakSet<THREE.Object3D>();
  private i = 0;
  ratio = 0.007;
  private _c = new THREE.Vector3();
  private _p = new THREE.Vector3();
  off = typeof location !== 'undefined' && new URLSearchParams(location.search).has('nosmallcull');

  setQuality(q: Quality) { this.ratio = RATIO[q] ?? 0.007; }

  /** (re)collect candidates: plain meshes up to ~2.5 m across, culled by the frustum normally */
  scan(scene: THREE.Object3D) {
    if (this.off) return;
    const out: THREE.Mesh[] = [];
    scene.traverse((o: any) => {
      if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh || o.frustumCulled === false || o.userData?.noSmallCull) return;
      const g = o.geometry as THREE.BufferGeometry;
      if (!g?.getAttribute?.('position')) return;
      if (!g.boundingSphere) g.computeBoundingSphere();
      if (!g.boundingSphere || g.boundingSphere.radius > 2.5) return;
      if (!this.culled.has(o) && !o.layers.isEnabled(0)) return;      // not ours to touch
      out.push(o);
    });
    // objects that left the list (removed) are restored if we had culled them
    this.list = out;
    this.i = 0;
  }

  update(camera: THREE.Camera) {
    const n = this.list.length;
    if (!n || this.off) return;
    camera.getWorldPosition(this._p);
    const per = Math.min(n, Math.max(200, Math.ceil(n / 6)));
    for (let k = 0; k < per; k++) {
      if (this.i >= n) this.i = 0;
      const o = this.list[this.i++];
      const g = o.geometry;
      const bs = g.boundingSphere;
      if (!bs || !o.parent) continue;
      this._c.copy(bs.center).applyMatrix4(o.matrixWorld);
      const e = o.matrixWorld.elements;
      const s = Math.sqrt(Math.max(e[0] * e[0] + e[1] * e[1] + e[2] * e[2], e[4] * e[4] + e[5] * e[5] + e[6] * e[6], e[8] * e[8] + e[9] * e[9] + e[10] * e[10]));
      const r = bs.radius * s;
      const d = Math.max(0.05, this._c.distanceTo(this._p) - r);
      const size = r / d;
      const was = this.culled.has(o);
      // hysteresis: cull below the ratio, bring back above 1.25 × it
      if (!was && size < this.ratio) { o.layers.disable(0); this.culled.add(o); }
      else if (was && size > this.ratio * 1.25) { o.layers.enable(0); this.culled.delete(o); }
    }
  }

  /** bring everything back (scene exit / quality change) */
  reset() { for (const o of this.list) if (this.culled.has(o)) { o.layers.enable(0); this.culled.delete(o); } }
}

export const SmallCull = new SmallCuller();

/* --------------------------------------------------------------------------------------------
 * Far LOD for heavy single meshes (shop interiors' GLB props, scooters, crates…): any plain mesh over
 * HEAVY_TRIS triangles gets a simplified copy (meshoptimizer, built lazily a few per second, cached per
 * geometry) and swaps to it once it is small on screen. Both passes (main + shadow) draw the light one.
 * ------------------------------------------------------------------------------------------ */
const HEAVY_TRIS = 6000;
const LOD_SIZE: Record<Quality, number> = { low: 0.09, medium: 0.065, high: 0.045, ultra: 0.032 };

class HeavyLoder {
  private list: { o: THREE.Mesh; full: THREE.BufferGeometry; far: boolean }[] = [];
  private seen = new WeakSet<THREE.Object3D>();
  private lods = new WeakMap<THREE.BufferGeometry, THREE.BufferGeometry | null>();
  private queue: THREE.BufferGeometry[] = [];
  private i = 0;
  size = 0.065;
  private _c = new THREE.Vector3();
  private _p = new THREE.Vector3();
  off = typeof location !== 'undefined' && new URLSearchParams(location.search).has('noheavylod');

  setQuality(q: Quality) { this.size = LOD_SIZE[q] ?? 0.065; }

  scan(scene: THREE.Object3D) {
    if (this.off) return;
    this.list = this.list.filter((e) => e.o.parent);
    scene.traverse((o: any) => {
      if (this.seen.has(o)) return;
      if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh || Array.isArray(o.material) || o.userData?.noLod) return;
      const g = o.geometry as THREE.BufferGeometry;
      if (!g?.getAttribute?.('position') || g.morphAttributes?.position || g.groups?.length > 1) return;
      if (triCount(g) < HEAVY_TRIS) return;
      this.seen.add(o);
      this.list.push({ o, full: g, far: false });
      if (!this.lods.has(g)) { this.lods.set(g, null); this.queue.push(g); }
    });
  }

  get pending() { return this.queue.length; }

  /** build at most one LOD per call (≈ 1–10 ms each); at runtime only small ones (big ones are built while the
   *  world is staged behind the cutscene: `all`) */
  buildSome(all = false) {
    const i = all ? 0 : this.queue.findIndex((g) => triCount(g) < 60000);
    if (i < 0) return;
    const g = this.queue.splice(i, 1)[0];
    if (!g) return;
    try {
      const r = Math.max(0.06, Math.min(0.3, 2500 / triCount(g)));
      this.lods.set(g, simplifyGeometry(g, r, 0.025));
    } catch { this.lods.set(g, null); }
  }

  update(camera: THREE.Camera) {
    const n = this.list.length;
    if (!n || this.off) return;
    camera.getWorldPosition(this._p);
    const per = Math.min(n, 60);
    for (let k = 0; k < per; k++) {
      if (this.i >= n) this.i = 0;
      const e = this.list[this.i++];
      const o = e.o;
      const lod = this.lods.get(e.full);
      if (!lod || !o.parent) continue;
      const bs = e.full.boundingSphere ?? (e.full.computeBoundingSphere(), e.full.boundingSphere!);
      this._c.copy(bs.center).applyMatrix4(o.matrixWorld);
      const m = o.matrixWorld.elements;
      const s = Math.sqrt(Math.max(m[0] * m[0] + m[1] * m[1] + m[2] * m[2], m[4] * m[4] + m[5] * m[5] + m[6] * m[6], m[8] * m[8] + m[9] * m[9] + m[10] * m[10]));
      const r = bs.radius * s;
      const size = r / Math.max(0.05, this._c.distanceTo(this._p) - r);
      const far = e.far ? size < this.size * 1.2 : size < this.size;
      if (far !== e.far) { e.far = far; o.geometry = far ? lod : e.full; }
    }
  }

  reset() { for (const e of this.list) if (e.far) { e.o.geometry = e.full; e.far = false; } }
}

export const HeavyLod = new HeavyLoder();
