import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/* ============================================================================================
 * mergeStatic(root): bake every plain mesh under a STATIC group into one mesh per material (geometry in the
 * root's space). A shrine shelf / cardboard pile / display item built from 20–120 little meshes becomes a
 * handful of draw calls (main pass and shadow pass). The root keeps its transform, name and registrations
 * (interaction raycasts hit the merged children). Skinned / instanced / animated parts (userData.dynamic,
 * userData.noMerge) and anything with morph targets or multi-material groups stay as they are.
 * ========================================================================================== */

const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();

function layoutKey(g: THREE.BufferGeometry): string {
  const a = Object.keys(g.attributes).sort().map((k) => { const at = g.attributes[k] as THREE.BufferAttribute; return `${k}:${at.itemSize}:${at.normalized ? 1 : 0}:${(at as any).isInterleavedBufferAttribute ? 'i' : (at.array as any).constructor.name}`; });
  return a.join(',') + (g.index ? '|idx' : '|noidx');
}

export function mergeStatic(root: THREE.Object3D, opts: { minMeshes?: number } = {}): { before: number; after: number } {
  root.updateMatrixWorld(true);
  _inv.copy(root.matrixWorld).invert();
  const groups = new Map<string, { mat: THREE.Material; geos: THREE.BufferGeometry[]; meshes: THREE.Mesh[]; cast: boolean; recv: boolean; order: number }>();
  let before = 0;
  const skipUnder = new Set<THREE.Object3D>();
  root.traverse((o: any) => {
    if (o !== root && (o.userData?.dynamic || o.userData?.noMerge)) skipUnder.add(o);
  });
  const skipped = (o: THREE.Object3D) => { for (let p: THREE.Object3D | null = o; p && p !== root; p = p.parent) if (skipUnder.has(p)) return true; return false; };
  root.traverse((o: any) => {
    if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh || !o.visible) return;
    if (skipped(o)) return;
    const g = o.geometry as THREE.BufferGeometry;
    if (!g?.getAttribute('position') || g.morphAttributes?.position || Array.isArray(o.material) || (g.groups?.length ?? 0) > 1) return;
    // an invisible ancestor means "toggled elsewhere": leave it alone
    for (let p = o.parent; p && p !== root; p = p.parent) if (!p.visible) return;
    before++;
    const mat = o.material as THREE.Material;
    const key = mat.uuid + '#' + layoutKey(g) + '#' + o.renderOrder;
    let e = groups.get(key);
    if (!e) groups.set(key, (e = { mat, geos: [], meshes: [], cast: false, recv: false, order: o.renderOrder }));
    _m.multiplyMatrices(_inv, o.matrixWorld);
    const c = g.clone();
    // interleaved attributes (some GLBs) → plain, so they merge
    for (const k of Object.keys(c.attributes)) { const at: any = c.attributes[k]; if (at.isInterleavedBufferAttribute) c.setAttribute(k, at.clone()); }
    c.applyMatrix4(_m);
    if (_m.determinant() < 0 && c.index) { const I = c.index.array as any; for (let i = 0; i < I.length; i += 3) { const t = I[i]; I[i] = I[i + 2]; I[i + 2] = t; } }
    e.geos.push(c); e.meshes.push(o); e.cast ||= o.castShadow; e.recv ||= o.receiveShadow;
  });
  const min = opts.minMeshes ?? 2;
  let after = before;
  for (const e of groups.values()) {
    if (e.geos.length < min) { for (const g of e.geos) g.dispose(); continue; }
    let merged: THREE.BufferGeometry | null = null;
    try { merged = mergeGeometries(e.geos, false); } catch { merged = null; }
    for (const g of e.geos) g.dispose();
    if (!merged) continue;
    merged.computeBoundingSphere(); merged.computeBoundingBox();
    const mesh = new THREE.Mesh(merged, e.mat);
    mesh.name = (root.name || 'merged') + ':merged';
    mesh.castShadow = e.cast; mesh.receiveShadow = e.recv; mesh.renderOrder = e.order;
    mesh.userData.merged = true;
    root.add(mesh);
    for (const o of e.meshes) o.removeFromParent();
    after -= e.meshes.length - 1;
  }
  // empty groups left behind
  const empties: THREE.Object3D[] = [];
  root.traverse((o) => { if (o !== root && !(o as any).isMesh && o.children.length === 0 && o.type === 'Group') empties.push(o); });
  for (const o of empties) o.removeFromParent();
  return { before, after };
}
