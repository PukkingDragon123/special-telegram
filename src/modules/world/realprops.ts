import { simplifyGeometry, simplifierReady, triCount } from '../../core/simplify';
import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js';
import { Assets } from '../../core/assets';
import { params } from '../../core/util';
import type { Game } from '../../game/game';
import { G, groups } from '../../sim/physics';
import { PROC_MODELS as BASE_PROC, ProcModel } from './realprops-proc';
import { TABLE_MODELS } from './realprops-table';
import { STALL_MODELS } from './realprops-stall';
import { VEHICLE_MODELS } from './realprops-vehicle';
import { libEntry } from './lib';
import { F5_MODELS } from './fill5-models';

/** evaluated lazily (realprops-proc imports this module back: no top-level use across the cycle) */
const procModel = (id: string): (() => Promise<ProcModel>) | undefined => BASE_PROC[id] ?? TABLE_MODELS[id] ?? STALL_MODELS[id] ?? VEHICLE_MODELS[id];

/**
 * REAL PROPS — photoscanned Poly Haven models (CC0, public/assets/gen/world/models, fetched and
 * optimized by scripts/polyhaven.mjs) plus a few properly modelled Thai things that have no scan
 * (red plastic stool, bucket, traffic cone — realprops-proc.ts), rendered with ONE InstancedMesh per
 * model part and given real physics:
 *
 *  - small / medium props are Rapier DYNAMIC bodies (convex hull, real mass & friction), created
 *    asleep exactly where they rest; the player controller, remote players' capsules, traffic and
 *    NPCs (proximity kicks) wake them and knock them over.
 *  - big / heavy props (shelves, hydrants, barriers, utility boxes) get fixed colliders.
 *  - ambient clutter is CLIENT-LOCAL (ARCHITECTURE §3): every peer simulates its own copy from the
 *    same deterministic placement; everything is tidied back home at the start of a new day.
 *  - instances are culled per frame (distance + frustum) and compacted into the instance buffers,
 *    so a model costs one draw call (+ one shadow pass) however many copies the map has; only
 *    awake bodies write matrices.
 */

export type PhysKind = 'dyn' | 'static' | 'none';
export type PropId = string;

export interface ModelDef {
  /** Poly Haven id (GLB at gen/world/models/<id>/<id>.glb); absent → procedural (PROC_MODELS) */
  file?: string;
  /** GLB path override (assets-relative), e.g. another module's models */
  path?: string;
  phys: PhysKind;
  /** kg (dynamic) */
  mass?: number;
  friction?: number;
  restitution?: number;
  /** collider for dynamic props (default hull) */
  collider?: 'hull' | 'box' | 'cyl';
  /** grey-normalise the albedo so instance colours give coloured plastic variants */
  recolor?: boolean;
  /** paint variants for textured models (vehicles): the instance colour is read as (hue shift 0..1, saturation ×,
   *  value ×) and only saturated texels (painted panels) are hue-rotated — tyres, seats, chrome stay as they are */
  hueVar?: boolean;
  /** visible distance factor (1 = normal, small props < 1) */
  far?: number;
  shadow?: boolean;
  /** albedo multiplier (street grime) */
  dirt?: number;
  /** base rotation applied to the model before normalising (radians, XYZ) */
  rot?: [number, number, number];
  /** extra uniform scale */
  scale?: number;
  /** origin: bottom centre (default), bottom-back (wall-mounted, back at z=0) or top centre (hanging) */
  anchor?: 'bottom' | 'back' | 'top';
  /** env-map intensity */
  env?: number;
  /** emissive intensity override (default: the GLB's, capped at 1.5) */
  emis?: number;
  /** only the meshes under the glTF node with exactly this name (Poly Haven packs variants side by side) */
  node?: string;
}

const M = (file: string, d: Omit<ModelDef, 'file'>): ModelDef => ({ file, ...d });
/** Every model the world uses. Masses are real (kg); frictions plastic≈0.5, rubber≈0.9, steel≈0.4. */
export const MODELS: Record<PropId, ModelDef> = {
  // ---- furniture
  monobloc: M('plastic_monobloc_chair_01', { phys: 'dyn', mass: 2.4, friction: 0.55, recolor: true, shadow: true }),
  metal_stool: M('metal_stool_02', { phys: 'dyn', mass: 3.5, friction: 0.5, shadow: true }),
  folding_stool: M('folding_wooden_stool', { phys: 'dyn', mass: 2.2, friction: 0.6, shadow: true }),
  thai_stool: { phys: 'dyn', mass: 0.7, friction: 0.55, recolor: true, shadow: true },
  // ---- containers
  crate: M('plastic_crate_02', { phys: 'dyn', mass: 1.6, friction: 0.55, recolor: true, shadow: true, collider: 'box' }),
  tote: M('industrial_pastic_container', { phys: 'dyn', mass: 2.5, friction: 0.55, recolor: true, shadow: true, collider: 'box' }),
  wood_crate: M('wooden_crate_01', { phys: 'dyn', mass: 6, friction: 0.7, shadow: true, collider: 'box' }),
  cardboard: M('cardboard_box_01', { phys: 'dyn', mass: 1.2, friction: 0.75, shadow: true, collider: 'box' }),
  jerrycan: M('plastic_jerrycan', { phys: 'dyn', mass: 4, friction: 0.5, recolor: true, far: 0.8, shadow: true }),
  gallon: M('plastic_bottle_gallon', { phys: 'dyn', mass: 1.0, friction: 0.45, far: 0.6 }),
  cleaner: M('multi_cleaner_5_litre', { phys: 'dyn', mass: 2.0, friction: 0.45, far: 0.6 }),
  lpg: M('small_lpg_tank', { phys: 'dyn', mass: 17, friction: 0.45, recolor: true, shadow: true, collider: 'cyl' }),
  lpg_small: M('propane_tank', { phys: 'dyn', mass: 9, friction: 0.45, recolor: true, shadow: true, collider: 'cyl' }),
  drum: M('barrel_03', { phys: 'dyn', mass: 22, friction: 0.5, recolor: true, shadow: true, collider: 'cyl' }),
  drum_red: M('Barrel_01', { phys: 'dyn', mass: 22, friction: 0.5, shadow: true, collider: 'cyl' }),
  bucket: { phys: 'dyn', mass: 0.6, friction: 0.5, recolor: true, far: 0.8, shadow: true },
  cone: { phys: 'dyn', mass: 1.1, friction: 0.7, recolor: true, far: 0.9, shadow: true },
  basket: M('wicker_basket_01', { phys: 'dyn', mass: 0.5, friction: 0.7, far: 0.7, collider: 'box' }),
  basket_lid: M('wicker_basket_02', { phys: 'dyn', mass: 0.8, friction: 0.7, far: 0.7 }),
  // ---- waste / cleaning
  trashbag: M('trashbag', { phys: 'dyn', mass: 3.5, friction: 0.9, restitution: 0.02, shadow: true, env: 0.8 }),
  broom: M('plastic_broom', { phys: 'dyn', mass: 0.5, friction: 0.6, far: 0.7 }),
  broom_wood: M('wooden_broom', { phys: 'dyn', mass: 0.6, friction: 0.6, far: 0.7 }),
  dustpan: M('dustpan', { phys: 'dyn', mass: 0.3, friction: 0.6, far: 0.6 }),
  wet_sign: M('WetFloorSign_01', { phys: 'dyn', mass: 0.9, friction: 0.6, far: 0.8, shadow: true }),
  // ---- junk
  tyre: M('old_tyre', { phys: 'dyn', mass: 8, friction: 0.95, restitution: 0.25, shadow: true, rot: [Math.PI / 2, 0, 0], collider: 'cyl' }),
  tyre_up: M('old_tyre', { phys: 'dyn', mass: 8, friction: 0.95, restitution: 0.25, shadow: true }),
  cement: M('cement_bag', { phys: 'dyn', mass: 25, friction: 0.9, restitution: 0, shadow: true, collider: 'box' }),
  can: M('can_rusted', { phys: 'dyn', mass: 0.3, friction: 0.5, far: 0.45 }),
  rat: M('street_rat', { phys: 'none', far: 0.4 }),
  // ---- plants
  plant_taro: M('potted_plant_02', { phys: 'dyn', mass: 9, friction: 0.7, shadow: true, collider: 'cyl' }),
  plant_aloe: M('potted_plant_04', { phys: 'dyn', mass: 1.5, friction: 0.7, far: 0.7, collider: 'cyl' }),
  pot_clay: M('planter_pot_clay', { phys: 'dyn', mass: 3, friction: 0.7, far: 0.7, collider: 'cyl' }),
  pot_ceramic: M('ceramic_pot', { phys: 'dyn', mass: 14, friction: 0.7, shadow: true }),
  // ---- big & heavy (static)
  shelf_steel: M('steel_frame_shelves_02', { phys: 'static', far: 1.4, shadow: true }),
  rack: M('worn_metal_rack', { phys: 'static', far: 1.4, shadow: true }),
  shelf_wood: M('wooden_display_shelves_01', { phys: 'static', far: 1.3, shadow: true }),
  hand_truck: M('hand_truck', { phys: 'static', far: 1.0, shadow: true }),
  utility_box: M('utility_box_01', { phys: 'static', far: 1.4, shadow: true }),
  power_box: M('power_box_01', { phys: 'static', far: 1.0, anchor: 'back' }),
  hydrant: M('fire_hydrant', { phys: 'static', far: 1.2, shadow: true }),
  barrier: M('concrete_road_barrier_02', { phys: 'static', far: 1.6, shadow: true }),
  bench_wood: M('painted_wooden_bench', { phys: 'dyn', mass: 14, friction: 0.7, shadow: true, collider: 'box', far: 1.1 }),
  // ---- density pass (fill.ts), Poly Haven CC0
  bin_metal: M('metal_trash_can', { phys: 'dyn', mass: 7, friction: 0.5, shadow: true, collider: 'cyl', node: 'metal_trash_can_handle_left' }),
  bin_rusty: M('metal_trash_can', { phys: 'dyn', mass: 7, friction: 0.5, shadow: true, collider: 'cyl', node: 'metal_trash_can_rust' }),
  cctv: M('security_camera_01', { phys: 'none', far: 0.7, anchor: 'back' }),
  wall_lamp: M('security_light', { phys: 'none', far: 0.9, anchor: 'back' }),
  plant_pot_big: M('potted_plant_01', { phys: 'dyn', mass: 11, friction: 0.7, shadow: false, collider: 'cyl', far: 0.75 }),   // 14.7k tris: no shadow pass, ~25 m at low (simplifying it shreds the leaves)
  planter_long: M('planter_box_02', { phys: 'static', shadow: true, far: 1.0 }),
  planter_tall: M('planter_box_03', { phys: 'static', shadow: true, far: 1.1 }),
  crate_milk: M('plastic_crate_01', { phys: 'dyn', mass: 1.2, friction: 0.55, shadow: true, collider: 'box', far: 0.8, recolor: true }),
  crate_low: M('plastic_crate_03', { phys: 'dyn', mass: 1.0, friction: 0.55, shadow: true, collider: 'box', far: 0.8, recolor: true }),
  jerry_metal: M('metal_jerrycan', { phys: 'dyn', mass: 5, friction: 0.5, far: 0.7, collider: 'box' }),
  ladder: M('ladder_sectioned_01', { phys: 'none', far: 1.0, shadow: true }),
  wood_stool: M('wooden_stool_02', { phys: 'dyn', mass: 2, friction: 0.6, far: 0.7, collider: 'box' }),
  painted_stool: M('painted_wooden_stool', { phys: 'dyn', mass: 2.5, friction: 0.6, far: 0.8, collider: 'box', shadow: true }),
  hose_reel: M('garden_hose_wall_mounted_01', { phys: 'none', far: 0.7, anchor: 'back' }),
  // ---- round 4 street fill (Poly Haven CC0, credits in gen/world/models/CREDITS.md)
  eatery_set: M('outdoor_table_chair_set_01', { phys: 'static', shadow: true, far: 1.1 }),
  wood_table: M('painted_wooden_table', { phys: 'dyn', mass: 9, friction: 0.6, shadow: true, collider: 'box', far: 1.0 }),
  wood_chair_a: M('painted_wooden_chair_01', { phys: 'dyn', mass: 3, friction: 0.6, shadow: true, collider: 'box', far: 0.9 }),
  wood_chair_b: M('painted_wooden_chair_02', { phys: 'dyn', mass: 3, friction: 0.6, shadow: true, collider: 'box', far: 0.9 }),
  metal_stool_b: M('metal_stool_01', { phys: 'dyn', mass: 2.5, friction: 0.5, shadow: true, collider: 'cyl', far: 0.8 }),
  menu_board: M('standing_chalkboard_01', { phys: 'dyn', mass: 4, friction: 0.6, shadow: true, collider: 'box', far: 0.9 }),
  hang_lamp: M('hanging_industrial_lamp', { phys: 'none', far: 0.8, anchor: 'top' }),
  barrel_stove: M('barrel_stove', { phys: 'static', shadow: true, far: 1.0 }),
  barrel_old: M('Barrel_02', { phys: 'dyn', mass: 18, friction: 0.6, shadow: true, collider: 'cyl', far: 1.0 }),
  generator: M('portable_generator', { phys: 'static', shadow: true, far: 0.9 }),
  tire_pump: M('tire_pump', { phys: 'dyn', mass: 1.5, friction: 0.6, far: 0.6 }),
  wheel_rim: M('rusted_wheel_rim_01', { phys: 'dyn', mass: 7, friction: 0.6, far: 0.7, collider: 'cyl' }),
  utility_box2: M('utility_box_02', { phys: 'none', far: 0.9, anchor: 'back' }),
  shrub: M('shrub_03', { phys: 'none', far: 1.0 }),
  weeds: M('weed_plant_02', { phys: 'none', far: 0.55 }),
  planter_wood: M('planter_box_01', { phys: 'static', shadow: true, far: 0.9 }),
  shelves_steel: M('steel_frame_shelves_03', { phys: 'static', shadow: true, far: 1.0 }),
  plastic_tub: M('plastic_container', { phys: 'dyn', mass: 1.5, friction: 0.55, far: 0.7, collider: 'box' }),
  jerry_green: M('metal_jerrycan_green', { phys: 'dyn', mass: 5, friction: 0.5, far: 0.7, collider: 'box' }),
  small_table: M('small_wooden_table_01', { phys: 'dyn', mass: 5, friction: 0.6, shadow: true, collider: 'box', far: 0.9 }),
  watering_can: M('watering_can_metal_01', { phys: 'dyn', mass: 0.8, friction: 0.5, far: 0.5 }),
  sacks: M('compost_bags', { phys: 'static', shadow: true, far: 0.9, node: 'compost_bags_floorstacked' }),
  ac_out: M('exterior_aircon_unit', { phys: 'none', shadow: true, far: 1.2, anchor: 'back', node: 'exterior_aircon_unit_rusted' }),
  ac_out_clean: M('exterior_aircon_unit', { phys: 'none', shadow: true, far: 1.2, anchor: 'back', node: 'exterior_aircon_unit' }),
  tree_small: M('tree_small_02', { phys: 'none', shadow: true, far: 2.5 }),
  tree_shrubby: M('island_tree_02', { phys: 'none', shadow: true, far: 2.2 }),
  // parked car under a dust cover (Poly Haven) — callers add their own static colliders
  covered_car: M('covered_car', { phys: 'none', shadow: true, far: 1.7 }),
  // ---- vehicles (realprops-vehicle.ts) — callers add their own static colliders
  scooter: { phys: 'none', recolor: true, shadow: true, far: 1.3 },
  food_cart: { phys: 'none', recolor: true, shadow: true, far: 1.5 },
  // ---- tables & table things (realprops-table.ts)
  thai_table: { phys: 'dyn', mass: 3.5, friction: 0.6, recolor: true, shadow: true, collider: 'box' },
  steel_table: { phys: 'dyn', mass: 8, friction: 0.5, shadow: true, collider: 'box' },
  caddy: { phys: 'dyn', mass: 1.3, friction: 0.5, far: 0.5, collider: 'box' },
  spoon_cup: { phys: 'dyn', mass: 0.35, friction: 0.5, far: 0.45, collider: 'cyl' },
  jug: { phys: 'dyn', mass: 1.2, friction: 0.5, recolor: true, far: 0.5 },
  glass_cup: { phys: 'dyn', mass: 0.25, friction: 0.5, far: 0.4, collider: 'cyl' },
  tissue: { phys: 'dyn', mass: 0.3, friction: 0.6, recolor: true, far: 0.45, collider: 'box' },
  styro_box: { phys: 'dyn', mass: 1.5, friction: 0.7, shadow: true, collider: 'box' },
  // ---- market stall detail (realprops-stall.ts)
  meat_belly: { phys: 'dyn', mass: 1.4, friction: 0.95, restitution: 0, far: 0.5, collider: 'box' },
  meat_belly2: { phys: 'dyn', mass: 1.1, friction: 0.95, restitution: 0, far: 0.5, collider: 'box' },
  meat_ribs: { phys: 'dyn', mass: 1.2, friction: 0.95, restitution: 0, far: 0.5, collider: 'box' },
  meat_dark: { phys: 'dyn', mass: 0.6, friction: 0.95, restitution: 0, far: 0.45, collider: 'box' },
  meat_chicken: { phys: 'dyn', mass: 1.5, friction: 0.95, restitution: 0, far: 0.5 },
  meat_minced: { phys: 'dyn', mass: 1.2, friction: 0.95, restitution: 0, far: 0.5 },
  chop_block: { phys: 'dyn', mass: 14, friction: 0.8, shadow: true, collider: 'cyl', far: 0.7 },
  cleaver: { phys: 'dyn', mass: 0.8, friction: 0.6, far: 0.45, collider: 'box' },
  hanging_scale: { phys: 'none', anchor: 'top', far: 0.7 },
  egg_tray: { phys: 'dyn', mass: 1.9, friction: 0.8, restitution: 0, far: 0.6, collider: 'box' },
  egg_shell: { phys: 'none', far: 0.3 },
  mist_bottle: { phys: 'dyn', mass: 0.6, friction: 0.5, recolor: true, far: 0.45 },
  bag_bundle: { phys: 'none', anchor: 'top', recolor: true, far: 0.5 },
  fridge: { phys: 'static', shadow: true, far: 1.2 },
  radio: M('boombox', { phys: 'dyn', mass: 2.8, friction: 0.6, far: 0.6, collider: 'box' }),
  cash_tin: M('cleaner_tin_01', { phys: 'dyn', mass: 0.4, friction: 0.5, far: 0.45, collider: 'cyl' }),
  bulb: M('lightbulb_01', { phys: 'none', anchor: 'top', far: 0.7, env: 1.2, emis: 0.7 }),   // the scan ships emissive ×10 → a white bloom blob in daylight
  bananas: M('bananas', { phys: 'none', far: 0.6 }),
  knife: M('fish_knife', { phys: 'none', far: 0.4 }),
  lychee: M('food_lychee_01', { phys: 'none', far: 0.3 }),
  lime: { path: 'gen/cooking/models/food_lime_01/food_lime_01.glb', file: 'food_lime_01', phys: 'none', far: 0.3 },
  // ---- round 5 fill (Poly Haven CC0 + Sketchfab CC-BY; fill5-models.ts, placed by fill5.ts)
  ...F5_MODELS,
  onion: { path: 'gen/cooking/models/yellow_onion/yellow_onion.glb', file: 'yellow_onion', phys: 'none', far: 0.3 },
};

/**
 * Shared-library models (public/assets/gen/lib, assets agent) replace my stand-ins as soon as they are in the
 * catalog (lib.ts registers them as `lib:<id>`; index.ts awaits loadLib() before the build steps).
 */
export const PREFER_LIB: Record<string, string[]> = {
  thai_stool: ['thai_stool'], steel_table: ['thai_table_steel'], caddy: ['condiment_caddy'], chop_block: ['tamarind_board', 'chopping_block'],
  lpg: ['lpg_15kg'], lpg_small: ['lpg_15kg'], fly_fan: ['fly_fan'], food_cart: ['food_cart', 'rot_khen_cart'], thai_table: ['thai_table_plastic', 'plastic_table'],
  basket: ['kradong', 'basket_woven'], pot_ceramic: ['ong_jar', 'water_jar'],
};
/** the id actually used for a placement (library model when available) */
export function resolveProp(id: PropId): PropId {
  const alts = PREFER_LIB[id];
  if (alts) for (const a of alts) if (MODELS['lib:' + a]) return 'lib:' + a;
  return id;
}
/** height of a model's top surface in metres (tables: where the setting goes) */
export function propHeight(id: PropId, fallback: number): number {
  const r = resolveProp(id);
  if (r.startsWith('lib:')) { const e = libEntry(r.slice(4)); if (e) return e.size_m[1]; }
  return fallback;
}

// ------------------------------------------------------------------ model loading

const shadowOnly = new Map<number, THREE.Material>();
/** material for shadow-only proxies: draws nothing in the main pass (depth test NEVER), normal depth in the shadow pass */
function shadowOnlyMat(side: THREE.Side) {
  let m = shadowOnly.get(side);
  if (!m) {
    m = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthFunc: THREE.NeverDepth, side });
    m.userData.noHull = true;
    shadowOnly.set(side, m);
  }
  return m;
}

export interface ModelPart { geom: THREE.BufferGeometry; mat: THREE.Material; tint: boolean; lod?: THREE.BufferGeometry | null }
export interface Model { parts: ModelPart[]; box: THREE.Box3; hull: Float32Array; radius: number; tris?: number; lodOk?: boolean }

const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);
/** texture sources created by this system (GLB images, grey-normalised canvases, proc textures): their CPU copies are
 *  dropped after the GPU upload (the page sits at 2–3 GB under SwiftShader; every 100 MB counts) */
export const ownedSources = new Set<THREE.Source>();
/** released sources → small copies, re-attached when the WebGL context is restored */
const lowRes = new Map<THREE.Source, ImageBitmap>();
let lowResHooked = false;
function keepLowRes(src: THREE.Source, img: any) {
  const done = () => { try { if (img instanceof ImageBitmap) img.close(); else if (img instanceof HTMLCanvasElement) img.width = img.height = 1; } catch { /* gone */ } };
  if (!img || !img.width || typeof createImageBitmap !== 'function') { done(); return; }
  createImageBitmap(img, { resizeWidth: Math.max(1, img.width >> 2), resizeHeight: Math.max(1, img.height >> 2), resizeQuality: 'medium' } as any)
    .then((b) => { lowRes.set(src, b); }).catch(() => { /* no fallback for this one */ }).finally(done);
}
export function hookLowResRestore(canvas: HTMLCanvasElement) {
  if (lowResHooked) return;
  lowResHooked = true;
  canvas.addEventListener('webglcontextrestored', () => {
    for (const [src, b] of lowRes) if (!src.data) { src.data = b; src.needsUpdate = true; }
  }, false);
}
export function ownTexture<T extends THREE.Texture>(t: T): T { ownedSources.add(t.source); return t; }
const TEX_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'clearcoatMap', 'clearcoatNormalMap'] as const;
const modelCache = new Map<string, Promise<Model | null>>();
const loaded = new Map<string, Model>();

/** float copy of every attribute (meshopt/quantized → Float32) so transforms can be baked */
function floatGeom(src: THREE.BufferGeometry, m: THREE.Matrix4): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'uv']) {
    const a = src.getAttribute(name) as THREE.BufferAttribute | undefined;
    if (!a) continue;
    const n = a.itemSize, out = new Float32Array(a.count * n);
    for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) out[i * n + k] = a.getComponent(i, k);
    g.setAttribute(name, new THREE.BufferAttribute(out, n));
  }
  if (src.index) g.setIndex(new THREE.BufferAttribute(Uint32Array.from(src.index.array as ArrayLike<number>), 1));
  g.applyMatrix4(m);
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  return g;
}

/** grey-normalised copy of a texture (keeps scuffs, prints, dirt) so instance colours recolour it */
function neutralTexture(t: THREE.Texture, target = 0.82): THREE.Texture {
  const img = t.image as CanvasImageSource & { width: number; height: number };
  if (!img || !img.width) return t;
  const cv = document.createElement('canvas');
  cv.width = img.width; cv.height = img.height;
  const ctx = cv.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, cv.width, cv.height);
  const p = d.data;
  let sum = 0;
  const n = p.length / 4;
  for (let i = 0; i < p.length; i += 4) sum += 0.3 * p[i] + 0.59 * p[i + 1] + 0.11 * p[i + 2];
  const k = (target * 255) / Math.max(1, sum / n);
  for (let i = 0; i < p.length; i += 4) {
    const l = Math.min(255, (0.3 * p[i] + 0.59 * p[i + 1] + 0.11 * p[i + 2]) * k);
    p[i] = p[i + 1] = p[i + 2] = l;
  }
  ctx.putImageData(d, 0, 0);
  const out = new THREE.CanvasTexture(cv);
  out.flipY = t.flipY; out.colorSpace = THREE.SRGBColorSpace;
  out.wrapS = t.wrapS; out.wrapT = t.wrapT; out.repeat.copy(t.repeat); out.offset.copy(t.offset);
  out.anisotropy = 4;
  return out;
}

/** instance colour = (hue shift, saturation ×, value ×) applied to saturated texels only (see ModelDef.hueVar) */
function hueVariant(m: THREE.MeshStandardMaterial) {
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
vec3 hpHueVar(vec3 c, vec3 p) {
  // rgb → hsv
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 q = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 r = mix(vec4(q.xyw, c.r), vec4(c.r, q.yzx), step(q.x, c.r));
  float d = r.x - min(r.w, r.y);
  vec3 hsv = vec3(abs(r.z + (r.w - r.y) / (6.0 * d + 1e-6)), d / (r.x + 1e-6), r.x);
  float paint = smoothstep(0.28, 0.5, hsv.y);          // only clearly painted texels
  vec3 h2 = vec3(fract(hsv.x + p.x), clamp(hsv.y * p.y, 0.0, 1.0), clamp(hsv.z * p.z, 0.0, 1.0));
  vec3 rgb = h2.z * mix(vec3(1.0), clamp(abs(fract(h2.x + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0), h2.y);
  return mix(c, rgb, paint);
}`)
      .replace('#include <color_fragment>', '')
      .replace('#include <map_fragment>', `#include <map_fragment>
#if defined( USE_INSTANCING_COLOR ) || defined( USE_COLOR )
diffuseColor.rgb = hpHueVar(diffuseColor.rgb, vColor.rgb);
#endif`);
  };
  m.customProgramCacheKey = () => 'hp-huevar-1';
}

const F5_DEFS = new Set<ModelDef>(Object.values(F5_MODELS));
function prepMaterial(src: THREE.Material, def: ModelDef): THREE.Material {
  const m = (src as THREE.MeshStandardMaterial).clone();
  if (m.transparent || (m as any).alphaMode === 'BLEND') { m.transparent = false; m.depthWrite = true; m.alphaTest = Math.max(m.alphaTest, 0.5); }
  if (m.map && def.recolor) m.map = neutralTexture(m.map);
  if (def.hueVar) hueVariant(m);
  for (const k of TEX_SLOTS) { const t = (m as any)[k] as THREE.Texture | null; if (t) ownTexture(t); }
  if (m.color) m.color.multiplyScalar(def.dirt ?? 0.92);
  m.envMapIntensity = def.env ?? 0.55;
  // some scans ship absurd emissive strengths (KHR_materials_emissive_strength 100 → a white bloom blob in daylight)
  if ((m as any).emissiveIntensity !== undefined) (m as any).emissiveIntensity = def.emis ?? Math.min((m as any).emissiveIntensity, F5_DEFS.has(def) ? 1.5 : 2);
  // KHR_materials_transmission (lamp/bulb glass): ONE visible transmissive material makes three render the whole
  // opaque scene a second time into the transmission target every frame (~+1.5M tris on the main road at low).
  // Plain alpha glass instead — it looks the same at prop scale.
  if (((m as any).transmission ?? 0) > 0) {
    (m as any).transmission = 0;
    if (/glass/i.test(m.name)) { m.transparent = true; m.opacity = Math.min(m.opacity, 0.35); m.depthWrite = false; m.alphaTest = 0; }   // sacks etc. just go opaque
  }
  if (m.map) m.map.anisotropy = 4;
  return m;
}

/** normalise parts: base rotation, origin at bottom centre (or back), hull points, radius */
function finishModel(parts: ModelPart[], def: ModelDef): Model {
  const rot = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(...(def.rot ?? [0, 0, 0])));
  const s = def.scale ?? 1;
  if (s !== 1) rot.premultiply(new THREE.Matrix4().makeScale(s, s, s));
  for (const p of parts) p.geom.applyMatrix4(rot);
  const box = new THREE.Box3();
  for (const p of parts) { p.geom.computeBoundingBox(); box.union(p.geom.boundingBox!); }
  const c = box.getCenter(new THREE.Vector3());
  const off = new THREE.Vector3(-c.x, def.anchor === 'top' ? -box.max.y : -box.min.y, def.anchor === 'back' ? -box.min.z : -c.z);
  for (const p of parts) { p.geom.translate(off.x, off.y, off.z); p.geom.computeBoundingBox(); p.geom.computeBoundingSphere(); }
  box.translate(off);
  // convex hull points (subsampled for big meshes)
  const pts: THREE.Vector3[] = [];
  let total = 0;
  for (const p of parts) total += p.geom.getAttribute('position').count;
  const step = Math.max(1, Math.floor(total / 4000));
  for (const p of parts) {
    const a = p.geom.getAttribute('position');
    for (let i = 0; i < a.count; i += step) pts.push(new THREE.Vector3().fromBufferAttribute(a, i));
  }
  let hullPts: THREE.Vector3[] = pts;
  try {
    const h = new ConvexHull().setFromPoints(pts);
    const set: THREE.Vector3[] = [];
    for (const f of h.faces) { let e = f.edge; do { set.push(e.head().point); e = e.next; } while (e !== f.edge); }
    const uniq = new Map<string, THREE.Vector3>();
    for (const v of set) uniq.set(`${v.x.toFixed(3)},${v.y.toFixed(3)},${v.z.toFixed(3)}`, v);
    hullPts = [...uniq.values()];
  } catch { /* fall back to all points */ }
  const hull = new Float32Array(hullPts.length * 3);
  hullPts.forEach((v, i) => { hull[i * 3] = v.x; hull[i * 3 + 1] = v.y; hull[i * 3 + 2] = v.z; });
  const size = box.getSize(new THREE.Vector3());
  return { parts, box, hull, radius: Math.max(0.05, size.length() / 2) };
}

async function loadGlb(def: ModelDef): Promise<Model | null> {
  const gltf = await loader.loadAsync(Assets.url(def.path ?? `gen/world/models/${def.file}/${def.file}.glb`));
  gltf.scene.updateMatrixWorld(true);
  const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const under = (o: THREE.Object3D) => { for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p.name === def.node) return true; return false; };
  gltf.scene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (def.node && !under(mesh)) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const g = floatGeom(mesh.geometry, mesh.matrixWorld);
    const list = byMat.get(mats[0]) ?? [];
    list.push(g);
    byMat.set(mats[0], list);
  });
  const parts: ModelPart[] = [];
  for (const [mat, gs] of byMat) {
    let geom = gs[0];
    if (gs.length > 1) {
      const { mergeGeometries } = await import('three/examples/jsm/utils/BufferGeometryUtils.js');
      geom = mergeGeometries(gs, false) ?? gs[0];
    }
    parts.push({ geom, mat: prepMaterial(mat, def), tint: !!def.recolor || !!def.hueVar });
  }
  return finishModel(parts, def);
}

async function loadProc(id: string, def: ModelDef): Promise<Model | null> {
  const make = procModel(id);
  if (!make) return null;
  const pm: ProcModel = await make();
  return finishModel(pm.parts.map((p) => ({ geom: p.geom, mat: p.mat, tint: p.tint ?? !!def.recolor })), { ...def, rot: undefined });
}

/** heavy models (> LOD_TRIS triangles) get a simplified far LOD per part (~12 %, meshoptimizer) */
const LOD_TRIS = 1800;
const lodOff = params.has('nolod');
async function buildLods(m: Model) {
  m.tris = m.parts.reduce((a, p) => a + triCount(p.geom), 0);
  if (lodOff || m.tris < LOD_TRIS || !(await simplifierReady())) return;
  const ratio = Math.max(0.05, Math.min(0.25, 700 / m.tris));
  let ok = true;
  for (const p of m.parts) {
    if (triCount(p.geom) < 120) { p.lod = p.geom; continue; }
    p.lod = simplifyGeometry(p.geom, ratio, 0.03);
    if (!p.lod) { p.lod = p.geom; ok = ok && triCount(p.geom) < 600; }
  }
  m.lodOk = ok || m.parts.some((p) => p.lod !== p.geom);
}

/** Load (once) and return a model; null if missing. */
export function loadModel(id: PropId): Promise<Model | null> {
  let p = modelCache.get(id);
  if (!p) {
    const def = MODELS[id];
    p = (def ? (def.file ? loadGlb(def) : loadProc(id, def)) : Promise.resolve(null))
      .then(async (m) => { if (m) { await buildLods(m); loaded.set(id, m); } return m; })
      .catch((e) => { console.warn('[realprops] model failed', id, e); return null; });
    modelCache.set(id, p);
  }
  return p;
}

/** Start loading the models the world always needs (call early, e.g. module init). */
/** round-5 fill models stream in on demand when placed (realprops build), they're not preloaded at boot */
export function preloadRealProps(ids: PropId[] = Object.keys(MODELS).filter((k) => !(k in F5_MODELS))) { for (const id of ids) loadModel(id); }

/**
 * A plain Object3D of a real prop for item visuals (restaurant chairs, shop goods…): sync, the meshes
 * fill in when the model is loaded. Origin bottom centre, facing +Z. `color` tints recolourable parts.
 */
export function realPropObject(id: PropId, o: { color?: THREE.ColorRepresentation; shadow?: boolean } = {}): THREE.Group {
  id = resolveProp(id);
  const g = new THREE.Group();
  g.name = 'real:' + id;
  const fill = (m: Model) => {
    for (const p of m.parts) {
      let mat = p.mat;
      if (o.color !== undefined && p.tint) {
        const key = id + ':' + new THREE.Color(o.color).getHexString() + ':' + (p.mat as any).uuid;
        mat = tintCache.get(key) ?? (() => { const c = (p.mat as THREE.MeshStandardMaterial).clone(); c.color.multiply(new THREE.Color(o.color)); tintCache.set(key, c); return c; })();
      }
      const mesh = new THREE.Mesh(p.geom, mat);
      mesh.castShadow = o.shadow ?? true; mesh.receiveShadow = true;
      g.add(mesh);
    }
  };
  const ready = loaded.get(id);
  if (ready) fill(ready); else loadModel(id).then((m) => m && fill(m));
  return g;
}
const tintCache = new Map<string, THREE.Material>();

// ------------------------------------------------------------------ placement registry + runtime

export interface PlaceOpts {
  /** extra rotation (radians) around X / Z after yaw — leaning, tipped over */
  rx?: number; rz?: number;
  scale?: number;
  color?: THREE.ColorRepresentation;
  /** override the model's physics kind */
  phys?: PhysKind;
}

interface Placement { id: PropId; m: THREE.Matrix4; color: THREE.Color | null; phys: PhysKind }

interface Inst {
  batch: Batch;
  m: Float32Array;          // current world matrix (16)
  home: THREE.Matrix4;
  x: number; y: number; z: number; r: number; s: number;
  color: THREE.Color | null;
  body: RAPIER.RigidBody | null;
  dyn: boolean;
  moved: boolean;
  kickT: number;
  cell: number;
}

interface Batch {
  id: PropId;
  def: ModelDef;
  model: Model;
  meshes: THREE.InstancedMesh[];
  inst: Inst[];
  matAttr: THREE.InstancedBufferAttribute;
  colAttr: THREE.InstancedBufferAttribute | null;
  far: number;
  dirty: boolean;
  /** far LOD (simplified parts) for heavy models: own instance buffers, instances beyond `lodNear` go here */
  lod: { meshes: THREE.InstancedMesh[]; matAttr: THREE.InstancedBufferAttribute; colAttr: THREE.InstancedBufferAttribute | null; near: number } | null;
}

const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _v = new THREE.Vector3(), _s = new THREE.Vector3(1, 1, 1), _e = new THREE.Euler();
const _frustum = new THREE.Frustum(), _pm = new THREE.Matrix4(), _sph = new THREE.Sphere();

/** One per built world. World builders register placements; build() turns them into instances + bodies. */
export class RealProps {
  readonly placements: Placement[] = [];
  private batches: Batch[] = [];
  private byHandle = new Map<number, Inst>();
  private dynList: Inst[] = [];
  private grid = new Map<number, Inst[]>();
  private game: Game | null = null;
  private root: THREE.Group | null = null;
  private lastCam = new THREE.Vector3(1e9, 0, 0);
  private lastDir = new THREE.Vector3();
  private frameN = 0;
  private day = -1;
  private npcPrev = new Map<number, [number, number, number]>();
  private released = false;
  /** my own scatter footprints (avoid overlapping clutter) */
  private occ = new Map<number, [number, number, number][]>();
  stats = { instances: 0, bodies: 0, dynamic: 0, awake: 0, visible: 0, drawn: 0, buildMs: 0 };
  /** plain objects (animated fans, swinging meat, wind tarps…) added to the world root at build */
  readonly objects: THREE.Object3D[] = [];
  /** per-frame animators, run only when the camera is within `r` metres of `p` */
  readonly anims: { p: THREE.Vector3; r: number; fn: (dt: number, t: number) => void }[] = [];
  private animT = 0;
  addObject(o: THREE.Object3D) { this.objects.push(o); return o; }
  animate(p: THREE.Vector3, r: number, fn: (dt: number, t: number) => void) { this.anims.push({ p, r, fn }); }

  /** world builders: register one prop. y = surface height. */
  add(id: PropId, x: number, y: number, z: number, yaw = 0, o: PlaceOpts = {}) {
    _q.setFromEuler(_e.set(o.rx ?? 0, yaw, o.rz ?? 0, 'YXZ'));
    const s = o.scale ?? 1;
    const m = new THREE.Matrix4().compose(_v.set(x, y, z), _q, _s.set(s, s, s));
    this.addMatrix(id, m, o);
  }
  addMatrix(id: PropId, m: THREE.Matrix4, o: PlaceOpts = {}) {
    id = resolveProp(id);
    const def = MODELS[id];
    if (!def) { console.warn('[realprops] unknown prop', id); return; }
    this.placements.push({ id, m, color: o.color !== undefined ? new THREE.Color(o.color) : null, phys: o.phys ?? def.phys });
  }

  // ---- scatter helpers (footprint bookkeeping so piles don't interpenetrate)
  private okey(x: number, z: number) { return (Math.floor(x) + 1000) * 4096 + (Math.floor(z) + 2000); }
  /** true if a circle (x,z,r) is free of my earlier scatter footprints */
  free(x: number, z: number, r: number) {
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const l = this.occ.get(this.okey(x + i, z + j));
      if (l) for (const [cx, cz, cr] of l) if (Math.hypot(x - cx, z - cz) < r + cr) return false;
    }
    return true;
  }
  claim(x: number, z: number, r: number) {
    const k = this.okey(x, z);
    const l = this.occ.get(k) ?? [];
    l.push([x, z, r]);
    this.occ.set(k, l);
  }

  // ------------------------------------------------------------------ build
  async build(game: Game, root: THREE.Group) {
    const t0 = performance.now();
    this.game = game;
    this.root = root;
    current = this;
    for (const o of this.objects) root.add(o);
    if (params.has('noreal')) { this.placements.length = 0; return; }
    const ids = [...new Set(this.placements.map((p) => p.id))];
    const q = game.engine.quality;
    const baseFar = q === 'low' ? 34 : q === 'medium' ? 48 : q === 'high' ? 64 : 85;
    const lodNear = q === 'low' ? 6 : q === 'medium' ? 9 : q === 'high' ? 13 : 18;
    const phys = game.physics;
    const R = phys?.R;
    if (phys) phys.world.updateSceneQueries();
    // STREAMING: each library model is placed the moment its GLB arrives instead of waiting for all ~80 of them;
    // the world becomes playable after a short grace period and the remaining decor pops in (behind the fade
    // or at a distance) as it loads.
    const add = (id: string, model: Awaited<ReturnType<typeof loadModel>>) => {
      if (!model || this.root !== root || current !== this) return;
      const def = MODELS[id];
      const list = this.placements.filter((p) => p.id === id);
      const n = list.length;
      const matAttr = new THREE.InstancedBufferAttribute(new Float32Array(n * 16), 16);
      matAttr.setUsage(THREE.DynamicDrawUsage);
      const anyColor = model.parts.some((p) => p.tint);
      const colAttr = anyColor ? new THREE.InstancedBufferAttribute(new Float32Array(n * 3).fill(1), 3) : null;
      colAttr?.setUsage(THREE.DynamicDrawUsage);
      const meshes = model.parts.map((p) => {
        const im = new THREE.InstancedMesh(p.geom, p.mat, n);
        im.instanceMatrix = matAttr;
        if (p.tint && colAttr) im.instanceColor = colAttr;
        im.count = 0;
        im.frustumCulled = false;
        im.castShadow = !!def.shadow && p === model.parts[0];   // the main part carries the shadow
        im.receiveShadow = true;
        im.name = 'real:' + id;
        im.matrixAutoUpdate = false;
        root.add(im);
        return im;
      });
      let lod: Batch['lod'] = null;
      if (model.lodOk && model.parts.every((p) => p.lod)) {
        const lm = new THREE.InstancedBufferAttribute(new Float32Array(n * 16), 16); lm.setUsage(THREE.DynamicDrawUsage);
        const lc = colAttr ? new THREE.InstancedBufferAttribute(new Float32Array(n * 3).fill(1), 3) : null; lc?.setUsage(THREE.DynamicDrawUsage);
        const lmeshes = model.parts.map((p) => {
          const im = new THREE.InstancedMesh(p.lod!, p.mat, n);
          im.instanceMatrix = lm;
          if (p.tint && lc) im.instanceColor = lc;
          im.count = 0; im.frustumCulled = false;
          im.castShadow = !!def.shadow && p === model.parts[0];
          im.receiveShadow = true; im.name = 'real:' + id + ':lod'; im.matrixAutoUpdate = false;
          root.add(im);
          return im;
        });
        // the near (full-detail) copies cast their shadow through the simplified mesh: a shadow-only proxy that
        // shares the near instance buffer and never passes the depth test in the main pass (opaque parts only)
        const p0 = model.parts[0], m0: any = p0.mat;
        if (def.shadow && p0.lod && p0.lod !== p0.geom && !m0.transparent && !(m0.alphaTest > 0) && !m0.alphaMap) {
          const px = new THREE.InstancedMesh(p0.lod, shadowOnlyMat(m0.side), n);
          px.instanceMatrix = matAttr;
          px.count = 0; px.frustumCulled = false; px.castShadow = true; px.receiveShadow = false;
          px.name = 'real:' + id + ':shadow'; px.matrixAutoUpdate = false; px.userData.noHull = true;
          root.add(px);
          meshes[0].castShadow = false;
          meshes.push(px);
        }
        // closer for small things (a stool is a few pixels at 10 m), further for big ones
        lod = { meshes: lmeshes, matAttr: lm, colAttr: lc, near: lodNear * Math.max(0.7, Math.min(2, model.radius / 0.45)) };
      }
      const batch: Batch = { id, def, model, meshes, inst: [], matAttr, colAttr, far: baseFar * (def.far ?? 1), dirty: true, lod };
      this.batches.push(batch);
      for (const p of list) {
        const inst: Inst = { batch, m: new Float32Array(16), home: p.m.clone(), x: 0, y: 0, z: 0, r: model.radius * p.m.getMaxScaleOnAxis(), s: p.m.getMaxScaleOnAxis(), color: p.color, body: null, dyn: false, moved: false, kickT: 0, cell: -1 };
        p.m.toArray(inst.m);
        inst.x = inst.m[12]; inst.y = inst.m[13]; inst.z = inst.m[14];
        if (phys && R && p.phys !== 'none') this.makeBody(inst, p.phys, phys);
        batch.inst.push(inst);
      }
    };
    const all = Promise.all(ids.map((id) => loadModel(id).then((m) => add(id, m), () => {}))).then(() => {
      this.stats.instances = this.placements.length;
      this.stats.buildMs = Math.round(performance.now() - t0);
      console.info(`[realprops] ${this.placements.length} props, ${this.batches.length} models, ${this.stats.bodies} bodies (${this.stats.dynamic} dynamic) in ${this.stats.buildMs} ms`);
    });
    (window as any).__realprops = this;
    const grace = Number(params.get('propwait') ?? 2500);
    await Promise.race([all, new Promise((r) => setTimeout(r, grace))]);
  }

  private makeBody(inst: Inst, kind: PhysKind, phys: NonNullable<Game['physics']>) {
    const R = phys.R, W = phys.world, def = inst.batch.def, model = inst.batch.model;
    const home = inst.home;
    home.decompose(_v, _q, _s);
    const sc = _s.x;
    const size = model.box.getSize(new THREE.Vector3()).multiplyScalar(sc);
    const ctr = model.box.getCenter(new THREE.Vector3()).multiplyScalar(sc);
    const boxDesc = () => R.ColliderDesc.cuboid(Math.max(0.02, size.x / 2), Math.max(0.02, size.y / 2), Math.max(0.02, size.z / 2)).setTranslation(ctr.x, ctr.y, ctr.z);
    let dyn = kind === 'dyn';
    if (dyn) {
      // a dynamic prop that starts inside static geometry would explode out when woken → keep it fixed
      const probe = new R.Cuboid(Math.max(0.01, size.x / 2 - 0.03), Math.max(0.01, size.y / 2 - 0.04), Math.max(0.01, size.z / 2 - 0.03));
      const c = _v.clone().add(new THREE.Vector3(ctr.x, ctr.y + 0.02, ctr.z).applyQuaternion(_q));
      const hit = W.intersectionWithShape({ x: c.x, y: c.y, z: c.z }, { x: _q.x, y: _q.y, z: _q.z, w: _q.w }, probe, undefined, groups(G.ALL, G.STATIC));
      if (hit) dyn = false;
    }
    let cd: RAPIER.ColliderDesc | null;
    if (dyn) {
      const coll = def.collider ?? 'hull';
      if (coll === 'box') cd = boxDesc();
      else if (coll === 'cyl') cd = R.ColliderDesc.cylinder(size.y / 2, Math.max(size.x, size.z) / 2).setTranslation(ctr.x, ctr.y, ctr.z);
      else {
        let pts = model.hull;
        if (sc !== 1) pts = pts.map((v) => v * sc) as Float32Array;
        cd = R.ColliderDesc.convexHull(pts) ?? boxDesc();
      }
      cd.setMass(def.mass ?? 2).setFriction(def.friction ?? 0.6).setRestitution(def.restitution ?? 0.08)
        .setCollisionGroups(groups(G.ITEM, G.STATIC | G.ITEM | G.PLAYER | G.NPC | G.VEHICLE));
      const bd = R.RigidBodyDesc.dynamic().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setSleeping(true).setLinearDamping(0.12).setAngularDamping(0.35).setCcdEnabled(false);
      const body = W.createRigidBody(bd);
      W.createCollider(cd, body);
      inst.body = body;
      inst.dyn = true;
      this.byHandle.set(body.handle, inst);
      this.dynList.push(inst);
      this.gridInsert(inst);
      this.stats.dynamic++;
    } else {
      cd = boxDesc().setFriction(0.7).setCollisionGroups(groups(G.STATIC, G.ALL));
      const body = W.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
      W.createCollider(cd, body);
      inst.body = body;
    }
    this.stats.bodies++;
  }

  private cellOf(x: number, z: number) { return (Math.floor(x / 2) + 500) * 2048 + (Math.floor(z / 2) + 1000); }
  private gridInsert(inst: Inst) {
    const c = this.cellOf(inst.x, inst.z);
    if (c === inst.cell) return;
    if (inst.cell >= 0) { const l = this.grid.get(inst.cell); if (l) { const i = l.indexOf(inst); if (i >= 0) l.splice(i, 1); } }
    let l = this.grid.get(c);
    if (!l) this.grid.set(c, (l = []));
    l.push(inst);
    inst.cell = c;
  }

  // ------------------------------------------------------------------ per frame
  frame(game: Game, dt: number) {
    const cam = game.camera;
    if (!cam || !this.batches.length) return;
    this.frameN++;
    // NOTE: the CPU copies are KEPT. Releasing them (closing the ImageBitmaps) saved memory but made every
    // library model lose its textures after a WebGL context loss/restore (three re-uploads from the CPU copy).
    // ?releaseTex opts back in for memory experiments.
    if (!this.released && this.frameN > 2) { this.released = true; if (new URLSearchParams(location.search).has('releaseTex')) this.releaseCpuTextures(game); }
    // new day: the shopkeepers tidy everything back home overnight
    const day = (game.g as any).day ?? 0;
    if (this.day !== day) { if (this.day >= 0) this.resetAll(); this.day = day; }
    // awake bodies → instance matrices
    let awake = 0;
    const W = game.physics?.world;
    if (W) W.forEachActiveRigidBody((b) => {
      const inst = this.byHandle.get(b.handle);
      if (!inst) return;
      awake++;
      const t = b.translation(), r = b.rotation();
      if (t.y < -8 || Math.abs(t.x) > 400 || Math.abs(t.z) > 400) { this.resetInst(inst); return; }
      _m.compose(_v.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.setScalar(inst.s));
      _m.toArray(inst.m);
      inst.x = t.x; inst.y = t.y; inst.z = t.z;
      inst.moved = true;
      inst.batch.dirty = true;
      this.gridInsert(inst);
    });
    this.stats.awake = awake;
    this.kickByNpcs(game, dt);
    this.animT += dt;
    if (this.anims.length) {
      cam.getWorldPosition(_v);
      for (const a of this.anims) if (a.p.distanceToSquared(_v) < a.r * a.r) a.fn(dt, this.animT);
    }
    // culling / compaction
    cam.getWorldPosition(_v);
    const dir = cam.getWorldDirection(new THREE.Vector3());
    const camMoved = _v.distanceToSquared(this.lastCam) > 0.25 || dir.dot(this.lastDir) < 0.9985;
    if (!camMoved && (this.frameN % 8) !== 0 && !this.batches.some((b) => b.dirty)) return;
    if (camMoved) { this.lastCam.copy(_v); this.lastDir.copy(dir); }
    _pm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_pm);
    const cx = _v.x, cy = _v.y, cz = _v.z;
    let visible = 0, drawn = 0;
    for (const b of this.batches) {
      if (!camMoved && !b.dirty && (this.frameN % 8) !== 0) { visible += b.meshes[0]?.count ?? 0; continue; }
      b.dirty = false;
      const far2 = b.far * b.far;
      const ma = b.matAttr.array as Float32Array, ca = b.colAttr?.array as Float32Array | undefined;
      const L = b.lod, la = L?.matAttr.array as Float32Array | undefined, lca = L?.colAttr?.array as Float32Array | undefined;
      const near2 = L ? L.near * L.near : Infinity;
      let n = 0, nl = 0;
      for (const it of b.inst) {
        const dx = it.x - cx, dy = it.y - cy, dz = it.z - cz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > far2) continue;
        _sph.center.set(it.x, it.y + it.r * 0.5, it.z); _sph.radius = it.r + 1.2;
        if (!_frustum.intersectsSphere(_sph)) continue;
        const c = it.color;
        if (d2 > near2 && la && !it.dyn) {
          la.set(it.m, nl * 16);
          if (lca) { lca[nl * 3] = c ? c.r : 1; lca[nl * 3 + 1] = c ? c.g : 1; lca[nl * 3 + 2] = c ? c.b : 1; }
          nl++;
          continue;
        }
        ma.set(it.m, n * 16);
        if (ca) { ca[n * 3] = c ? c.r : 1; ca[n * 3 + 1] = c ? c.g : 1; ca[n * 3 + 2] = c ? c.b : 1; }
        n++;
      }
      for (const m of b.meshes) { m.count = n; m.visible = n > 0; }
      if (n) { b.matAttr.clearUpdateRanges(); b.matAttr.addUpdateRange(0, n * 16); b.matAttr.needsUpdate = true; if (b.colAttr) { b.colAttr.clearUpdateRanges(); b.colAttr.addUpdateRange(0, n * 3); b.colAttr.needsUpdate = true; } }
      if (L) {
        for (const m of L.meshes) { m.count = nl; m.visible = nl > 0; }
        if (nl) { L.matAttr.clearUpdateRanges(); L.matAttr.addUpdateRange(0, nl * 16); L.matAttr.needsUpdate = true; if (L.colAttr) { L.colAttr.clearUpdateRanges(); L.colAttr.addUpdateRange(0, nl * 3); L.colAttr.needsUpdate = true; } }
        if (nl) drawn += L.meshes.length;
      }
      visible += n + nl;
      if (n) drawn += b.meshes.length;
    }
    this.stats.visible = visible;
    this.stats.drawn = drawn;
  }

  /** NPCs have no physics bodies: kick the props they walk into (client-local, from replicated positions) */
  private kickByNpcs(game: Game, dt: number) {
    if (!dt) return;
    const now = performance.now() / 1000;
    const seen = new Set<number>();
    const ents = game.state.all('npc');
    for (const e of ents) {
      const p = e.p;
      if (!p) continue;
      seen.add(e.id);
      const prev = this.npcPrev.get(e.id);
      this.npcPrev.set(e.id, [p[0], p[1], p[2]]);
      if (!prev) continue;
      const vx = (p[0] - prev[0]) / dt, vz = (p[2] - prev[2]) / dt;
      const sp = Math.hypot(vx, vz);
      if (sp < 0.3 || sp > 12) continue;
      const cx = Math.floor(p[0] / 2), cz = Math.floor(p[2] / 2);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const l = this.grid.get((cx + i + 500) * 2048 + (cz + j + 1000));
        if (!l) continue;
        for (const it of l) {
          if (!it.body || now - it.kickT < 0.5) continue;
          const dx = it.x - p[0], dz = it.z - p[2];
          const d = Math.hypot(dx, dz);
          if (d > 0.32 + Math.min(0.35, it.r * 0.6) || it.y > p[1] + 0.9) continue;
          // push along the walking direction, a bit sideways away from the legs, plus a little lift
          const mass = it.body.mass();
          const k = mass * Math.min(2.2, sp) * 0.75;
          const nx = vx / sp + (dx / (d || 1)) * 0.6, nz = vz / sp + (dz / (d || 1)) * 0.6;
          it.body.applyImpulseAtPoint({ x: nx * k, y: k * 0.25, z: nz * k }, { x: it.x, y: it.y + 0.25, z: it.z }, true);
          it.kickT = now;
        }
      }
    }
    if (this.npcPrev.size > seen.size + 32) for (const id of [...this.npcPrev.keys()]) if (!seen.has(id)) this.npcPrev.delete(id);
  }

  /** upload every texture my materials use, then drop the CPU copies of the sources I own */
  private releaseCpuTextures(game: Game) {
    const R = game.engine.renderer;
    hookLowResRestore(R.domElement);
    const mats = new Set<THREE.Material>();
    for (const b of this.batches) for (const m of b.meshes) mats.add(m.material as THREE.Material);
    for (const o of this.objects) o.traverse((x) => { const mm = (x as THREE.Mesh).material; if (mm) (Array.isArray(mm) ? mm : [mm]).forEach((q) => mats.add(q)); });
    const texs = new Set<THREE.Texture>();
    for (const m of mats) for (const k of TEX_SLOTS) { const t = (m as any)[k] as THREE.Texture | null; if (t) texs.add(t); }
    let freed = 0;
    try {
      for (const t of texs) if (t.image && ownedSources.has(t.source)) R.initTexture(t);
      const done = new Set<THREE.Source>();
      for (const t of texs) {
        const src = t.source;
        if (!ownedSources.has(src) || done.has(src) || !src.data) continue;
        // the source may also back textures of models nobody placed yet: keep those
        done.add(src);
        const img = src.data as any;
        // keep a quarter-size copy (1/16 of the memory) so a WebGL context loss (driver reset, GPU switch) brings
        // the props back slightly blurry instead of untextured; full size is only on the GPU
        keepLowRes(src, img);
        if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) { freed += img.width * img.height * 4; }
        else if (img instanceof HTMLCanvasElement) { freed += img.width * img.height * 4; }
        else if (img && img.width) freed += img.width * img.height * 4;
        src.data = null;
      }
    } catch (e) { console.warn('[realprops] release', e); }
    console.info(`[realprops] released ~${Math.round(freed / 1048576)} MB of CPU texture copies`);
  }

  private resetInst(inst: Inst) {
    const b = inst.body;
    inst.home.toArray(inst.m);
    inst.x = inst.m[12]; inst.y = inst.m[13]; inst.z = inst.m[14];
    inst.moved = false;
    inst.batch.dirty = true;
    this.gridInsert(inst);
    if (!b) return;
    inst.home.decompose(_v, _q, _s);
    b.setTranslation({ x: _v.x, y: _v.y, z: _v.z }, false);
    b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, false);
    b.setLinvel({ x: 0, y: 0, z: 0 }, false);
    b.setAngvel({ x: 0, y: 0, z: 0 }, false);
    b.sleep();
  }
  resetAll() { for (const it of this.dynList) if (it.moved) this.resetInst(it); }

  dispose() {
    for (const b of this.batches) { for (const m of b.meshes) m.removeFromParent(); for (const m of b.lod?.meshes ?? []) m.removeFromParent(); }
    for (const o of this.objects) o.removeFromParent();
    this.batches = [];
    this.byHandle.clear();
    this.dynList = [];
    this.grid.clear();
    if (current === this) current = null;
  }
}

let current: RealProps | null = null;
/** world module frame hook */
export function realPropsFrame(game: Game, dt: number) { if (current && game.scene && current["root"]?.parent === game.scene) current.frame(game, dt); }
export function realProps() { return current; }
