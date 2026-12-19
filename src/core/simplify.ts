import * as THREE from 'three';
import { MeshoptSimplifier } from 'meshoptimizer';

/* ============================================================================================
 * Far-LOD geometry: meshoptimizer's simplifier (MIT, WASM) on an indexed copy of a geometry.
 * Used for distant instances of heavy library props (a 10k-triangle stool 15 m away is a few pixels, but
 * a street of them was > 500 k triangles per frame, twice: main pass + sun shadow).
 * ========================================================================================== */

let ready: Promise<boolean> | null = null;
export function simplifierReady(): Promise<boolean> {
  return (ready ??= MeshoptSimplifier.ready.then(() => MeshoptSimplifier.supported, () => false));
}

export function triCount(g: THREE.BufferGeometry): number {
  return (g.index ? g.index.count : g.getAttribute('position')?.count ?? 0) / 3;
}

/**
 * Simplified copy of `g` with about `ratio` of its triangles (never below `minTris`), keeping every vertex
 * attribute (UVs / normals / colours stay valid: only the index buffer changes, then unused vertices are dropped).
 * Returns null when the simplifier is unavailable or can't reduce it meaningfully.
 */
export function simplifyGeometry(g: THREE.BufferGeometry, ratio: number, maxError = 0.02, minTris = 60): THREE.BufferGeometry | null {
  if (!MeshoptSimplifier.supported) return null;
  const pos = g.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  if (!pos) return null;
  const n = pos.count;
  const P = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { P[i * 3] = pos.getX(i); P[i * 3 + 1] = pos.getY(i); P[i * 3 + 2] = pos.getZ(i); }
  const src = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : Uint32Array.from({ length: n }, (_, i) => i);
  const tris = src.length / 3;
  const target = Math.max(minTris, Math.floor(tris * ratio)) * 3;
  if (target >= src.length * 0.85) return null;
  let out: Uint32Array;
  try {
    // non-indexed input (every triangle has its own vertices) can't collapse edges: weld positions first
    const idx = g.index ? src : weld(P, n);
    [out] = MeshoptSimplifier.simplify(idx, P, 3, target, maxError, ['LockBorder']);
    if (out.length >= idx.length * 0.85 || out.length < 3) {
      [out] = MeshoptSimplifier.simplify(idx, P, 3, target, maxError * 4);
    }
  } catch { return null; }
  if (out.length >= src.length * 0.85 || out.length < 3) return null;
  // compact: keep only referenced vertices
  const remap = new Int32Array(n).fill(-1);
  let m = 0;
  for (let i = 0; i < out.length; i++) { const v = out[i]; if (remap[v] < 0) remap[v] = m++; }
  const res = new THREE.BufferGeometry();
  for (const name of Object.keys(g.attributes)) {
    const a = g.getAttribute(name) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
    const it = a.itemSize;
    const Ctor = (a.array as any).constructor as { new (n: number): THREE.TypedArray };
    const arr = new Ctor(m * it);
    for (let v = 0; v < n; v++) {
      const r = remap[v];
      if (r < 0) continue;
      for (let k = 0; k < it; k++) arr[r * it + k] = (a as any).getComponent ? (a as any).getComponent(v, k) : k === 0 ? a.getX(v) : k === 1 ? a.getY(v) : k === 2 ? a.getZ(v) : a.getW(v);
    }
    res.setAttribute(name, new THREE.BufferAttribute(arr, it, a.normalized));
  }
  const I = m > 65535 ? new Uint32Array(out.length) : new Uint16Array(out.length);
  for (let i = 0; i < out.length; i++) I[i] = remap[out[i]];
  res.setIndex(new THREE.BufferAttribute(I, 1));
  res.computeBoundingBox();
  res.computeBoundingSphere();
  return res;
}

/** index buffer that shares vertices with identical positions (for unindexed soups) */
function weld(P: Float32Array, n: number): Uint32Array {
  const map = new Map<string, number>();
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(P[i * 3] * 1e4)},${Math.round(P[i * 3 + 1] * 1e4)},${Math.round(P[i * 3 + 2] * 1e4)}`;
    let v = map.get(k);
    if (v === undefined) { v = i; map.set(k, i); }
    out[i] = v;
  }
  return out;
}
