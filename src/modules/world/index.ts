import * as THREE from 'three';
import { uploadSliced } from '../../core/texupload';
import { DetailCull } from '../../core/detailcull';
import { ClothSpots } from '../cloth/api';
import { defineModule } from '../../game/contracts';
import type { WorldAPI, AnchorPt } from '../../game/contracts';
import type { Game } from '../../game/game';
import { ANCHORS, ZONES, zoneAt } from '../../game/mapplan';
import { Assets } from '../../core/assets';
import { RNG } from '../../core/rng';
import { params } from '../../core/util';
import { WB, Kind } from './geo';
import { loadWorldTextures, layerLookup, makeWorldMaterial, makeWorldCutDepth, makeSignMaterial, makeDecalMaterial, makeFoliageMaterial, makeGlassMaterial, makeRoomMaterial, U, WorldTex } from './mats';
import { Atlas } from './atlas';
import { Atmosphere, preloadHdris } from './sky';
import { NightLights } from './lights';
import { buildNav, Nav } from './nav';
import { buildStreets, buildBaseGround, Ctx } from './streets';
import { makeProps } from './props';
import { preloadRealProps, realPropsFrame } from './realprops';
import { loadLib } from './lib';
import { buildClutter } from './clutter';
import { buildRows, ShopCtx } from './shophouse';
import { ROWS, groundHeight } from './layout';
import { loadSigns, SignSys } from './signs';
import { buildSpecial } from './buildings';
import { buildPoles } from './wires';
import { buildMarket } from './market';
import { buildCanal, pendingWater } from './canal';
import { buildRural } from './rural';
import { buildStreetLife } from './dressing';
import { loadFoliage, FoliageSys } from './foliage';
import { installDebug, DebugCam } from './debug';
import { Weather } from './weather';
import { installReflection } from './reflect';
import { installDrainFx, drainsFrame, publicDrains } from './drains';
import { ARCH } from './archmodels';

/**
 * WORLD MODULE — builds ซอยเฮียผัด and its surroundings (see docs/MAP_PLAN.md):
 * shophouses, streets, market, canal, rural edge, wires, lights, sky & day/night, colliders, nav.
 */

interface WorldState {
  game: Game;
  root: THREE.Group;
  atmo: Atmosphere;
  lights: NightLights;
  details: THREE.Mesh[];
  bases: THREE.Mesh[];
  casters: THREE.Mesh[];
  nav: Nav;
  frameN: number;
  dbg: DebugCam | null;
  weather: Weather;
  stats: { drawMeshes: number; tris: number; buildMs: number };
}

let preload: Promise<{ tex: WorldTex; decals: Atlas | null; signs: SignSys | null; fol: FoliageSys | null }> | null = null;
let S: WorldState | null = null;

function startPreload(game: Game) {
  if (preload) return preload;
  preload = (async () => {
    const tp = performance.now();
    const worldMan = await Assets.jsonSafe<any>('textures/world/manifest.json', null);
    const size = game.engine.quality === 'low' ? 256 : 512;
    const atlasSize = game.engine.quality === 'low' ? 2048 : 4096;   // sign atlas (readable text)
    // decal + foliage atlases: 2048 below high (each 4096² atlas is ~85 MB of VRAM with mips)
    const softAtlas = game.engine.quality === 'high' || game.engine.quality === 'ultra' ? 4096 : 2048;
    const [tex, decals, signs, fol] = await Promise.all([
      loadWorldTextures(size, worldMan).then((r) => { TIMES.texArrays = Math.round(performance.now() - tp); return r; }),
      loadDecals(worldMan, softAtlas).then((r) => { TIMES.decals = Math.round(performance.now() - tp); return r; }).catch((e) => { console.warn('[world] decals', e); return null; }),
      loadSigns(atlasSize).then((r) => { TIMES.signs = Math.round(performance.now() - tp); return r; }).catch((e) => { console.warn('[world] signs', e); return null; }),
      loadFoliage(softAtlas).then((r) => { TIMES.foliage = Math.round(performance.now() - tp); return r; }).catch((e) => { console.warn('[world] foliage', e); return null; }),
    ]);
    return { tex, decals, signs, fol };
  })();
  return preload;
}

/** decal atlas from textures/world (+ our gen/world extras) */
async function loadDecals(man: any, atlasSize = 4096): Promise<Atlas | null> {
  const base = 'textures/world/';
  const D = (id: string, w: number, h: number) => ({ id, url: base + id + '.png', w, h });
  const items = [
    D('decal_puddles', 512, 512), D('decal_oil_stains', 512, 512), D('decal_asphalt_patches', 768, 768), D('decal_gum_spots', 256, 256),
    D('decal_puddles_photo', 1024, 1024), D('decal_oil_stains_photo', 1024, 1024), D('decal_potholes_photo', 1024, 1024), D('decal_moss_photo', 768, 768),
    D('decal_torn_posters_photo', 1024, 1024), D('decal_wall_grime_streaks_photo', 1024, 1024), D('decal_litter_atlas', 1024, 1024),
    D('decal_cigarette_butts_photo', 512, 142), D('decal_gum_spots_photo', 512, 172), D('decal_flyers_loan_cluster_photo', 452, 512),
    D('manhole_round_iron', 384, 384), D('manhole_round_drain', 384, 384), D('manhole_round_electric', 384, 384),
    D('roadline_white_edge_photo', 48, 768), D('roadline_double_yellow_photo', 96, 768), D('roadline_white_worn', 48, 512),
    D('roadline_yellow_worn', 48, 512), D('roadline_double_yellow_worn', 96, 512), D('roadline_white_dashed_photo', 256, 256),
    D('roadmark_zebra_worn_photo', 1024, 768), D('roadmark_zebra_worn', 512, 512),
  ];
  // any extra decals listed in the world manifest (png with alpha)
  if (man) for (const [k, v] of Object.entries<any>(man)) {
    if (items.some((i) => i.id === k)) continue;
    const f = v?.file ?? v?.rgba ?? v?.files?.rgba;
    if (typeof f === 'string' && f.endsWith('.png')) items.push({ id: k, url: f.startsWith('textures') ? f : base + f, w: 512, h: 512 });
  }
  // our own real-photo decals (graffiti, stains, posters) from gen/world
  const gen = await Assets.jsonSafe<any>('gen/world/decals.json', null);
  if (gen) for (const d of gen.items ?? []) items.push({ id: d.id, url: 'gen/world/' + d.file, w: d.w ?? 512, h: d.h ?? 512 });
  return Atlas.build(items, atlasSize, 4);
}

const TIMES: Record<string, number> = {};
(window as any).__worldTimes = TIMES;
async function buildWorld(game: Game) {
  ClothSpots.clear();      // shophouses re-publish their laundry lines for the cloth module
  const t0 = performance.now();
  const assets = await startPreload(game);
  await loadLib().catch(() => []);   // shared library models (lib:<id>) must be registered before props are placed
  TIMES.preloadWait = performance.now() - t0;
  const tex = assets.tex;
  const root = new THREE.Group();
  root.name = 'world';
  const w = new WB(layerLookup(tex));
  const seed = 20261018;
  const rng = new RNG(seed);
  const phys = { box: (c: number[], s: number[], yaw = 0) => { game.physics.addBox(c, s, yaw); } };
  const props = makeProps(w);
  const q = game.engine.quality;
  const lights = new NightLights(q === 'low' ? 4 : q === 'medium' ? 6 : 8);
  const anchors: Record<string, AnchorPt> = JSON.parse(JSON.stringify(ANCHORS));
  const ctx: Ctx = { w, rng, decals: assets.decals, phys };
  const shopCtx: ShopCtx = { w, props, lights, signs: assets.signs, decals: assets.decals, phys, anchors, managed: new Set(['kitchen_shop', 'plastic_shop', 'gas_shop', 'furniture_store', 'furniture_store_2']), fol: assets.fol };

  // ---------------------------------------------------------------- build everything
  const step = (name: string, fn: () => void) => { const t = performance.now(); try { fn(); } catch (e) { console.error('[world] build step failed:', name, e); } const dt = performance.now() - t; TIMES[name] = Math.round(dt); };
  ARCH.reset();   // buildings: library model placements (AC units…)
  step('streets', () => buildStreets(ctx));
  step('rows', () => buildRows(shopCtx, ROWS));
  const extraHoles: { x0: number; z0: number; x1: number; z1: number }[] = [];
  step('special', () => buildSpecial({ ...shopCtx, rng, holes: extraHoles, fol: assets.fol }));
  step('market', () => buildMarket({ ...shopCtx, rng, fol: assets.fol }));
  step('poles', () => buildPoles({ w, rng, lights, phys, props }));
  step('canal', () => buildCanal({ ...shopCtx, rng, holes: extraHoles, fol: assets.fol }));
  step('rural', () => buildRural({ ...shopCtx, rng, holes: extraHoles, fol: assets.fol }));
  step('life', () => buildStreetLife({ ...shopCtx, rng, fol: assets.fol }));
  step('ground', () => buildBaseGround(ctx, extraHoles));
  step('clutter', () => buildClutter(game, props.real, anchors));   // assets: library clutter (after all dressing, before props.real.build)

  // ---------------------------------------------------------------- materials + meshes
  const worldMat = makeWorldMaterial(tex);
  const cutMat = makeWorldMaterial(tex, true);
  const signMat = makeSignMaterial(assets.signs?.atlas.tex ?? new THREE.Texture());
  const decalMat = makeDecalMaterial(assets.decals?.tex ?? new THREE.Texture());
  const fol = makeFoliageMaterial(assets.fol?.atlas.tex ?? new THREE.Texture());
  const mats: Record<Kind, THREE.Material> = { world: worldMat, cut: cutMat, sign: signMat, decal: decalMat, fol: fol.mat, glass: makeGlassMaterial(), room: makeRoomMaterial(tex) };
  let tf = performance.now();
  const meshes = w.finalize(mats, { shadows: { world: true, cut: true, sign: false, decal: false, fol: true, glass: false, room: false } });
  TIMES.finalize = Math.round(performance.now() - tf);
  const details: THREE.Mesh[] = [];
  const bases: THREE.Mesh[] = [];
  let tris = 0;
  const cutDepth = makeWorldCutDepth(tex);
  for (const m of meshes) {
    if (m.kind === 'fol') m.mesh.customDepthMaterial = fol.depth;
    if (m.kind === 'cut') m.mesh.customDepthMaterial = cutDepth;
    root.add(m.mesh);
    if (m.group === 'detail') details.push(m.mesh); else bases.push(m.mesh);
    tris += (m.mesh.geometry.index?.count ?? 0) / 3;
  }

  for (const o of pendingWater.splice(0)) root.add(o);
  installDrainFx(root);   // buildings: sewer water + drain steam
  void ARCH.build(root);
  // ---------------------------------------------------------------- atmosphere & lights
  tf = performance.now();
  const atmo = new Atmosphere(game);
  await atmo.loadHdris();
  TIMES.hdri = Math.round(performance.now() - tf);
  atmo.attach(game.scene!);
  lights.build();
  root.add(lights.root);
  game.scene!.add(root);
  tf = performance.now(); await props.real.build(game, root); TIMES.realProps = Math.round(performance.now() - tf);
  if (params.has('time') && game.isHost) {
    const t = Number(params.get('time'));
    if (Number.isFinite(t)) game.g.time = Math.min(23.95, Math.max(4, t));
    if (params.has('freeze')) game.g.freezeTime = true;
  }

  // ---------------------------------------------------------------- nav + API
  tf = performance.now();
  const nav = buildNav(ZONES);
  TIMES.nav = Math.round(performance.now() - tf);
  const api: WorldAPI & Record<string, any> = {
    anchors,
    anchor: (n: string) => anchors[n] ?? ANCHORS[n] ?? { p: [0, 0, 0] },
    zones: ZONES,
    zoneAt,
    nav,
    groundY: (x: number, z: number) => groundHeight(x, z),
    root,
    addNightLight: (l: THREE.Light | THREE.Object3D, intensity?: number) => {
      if (!l.parent) root.add(l);
      lights.addCustom(l, intensity);
    },
    /** extra: a virtual light for the night pool (no shader recompiles) */
    addLightPoint: (p: THREE.Vector3, color: number | THREE.Color = 0xffc080, intensity = 10, range = 10, glow = 0.6) =>
      lights.add({ p: p.clone(), color: color instanceof THREE.Color ? color : new THREE.Color(color), intensity, range, glow, kind: 'custom' }),
    /** 0 day … 1 night (smooth), as used for lights */
    get night() { return atmo.night; },
    /** set false to stop the world from driving the post-processing grade (skill tree, cutscenes) */
    get autoLook() { return atmo.autoLook; },
    set autoLook(v: boolean) { atmo.autoLook = v; },
    weather: { get rain() { return (game.g as any).rain ?? 0; } },
    get rain() { return (game.g as any).rain ?? 0; },
    sunDir: atmo.sunDir,
    stats: { meshes: meshes.length, tris: Math.round(tris), buildMs: 0 },
    drains: publicDrains(),
  };
  game.world = api;

  // bake the environment once and pre-compile every program now (no hitches when walking into new areas)
  tf = performance.now();
  try {
    atmo.update(0.016, game.camera);
    // (the real shader compile happens in world-scene prewarmShaders, against the post-processing target)
  } catch (e) { console.warn('[world] precompile', e); }
  TIMES.compile = Math.round(performance.now() - tf);
  releaseCpuCopies(game, assets);
  // debug: anchors, fly camera
  const dbg = installDebug(game, root, anchors, nav);
  const unRefl = installReflection(game, meshes, [atmo.sky, lights.root]);   // buildings: puddle reflections
  const offR = game.events.on('world:exit', () => { offR(); unRefl(); });
  const weather = new Weather(game, root);
  const casters = meshes.filter((m) => m.mesh.castShadow).map((m) => m.mesh);
  S = { game, root, atmo, lights, details, bases, casters, nav, frameN: 0, dbg, weather, stats: { drawMeshes: meshes.length, tris, buildMs: performance.now() - t0 } };
  api.stats.buildMs = Math.round(performance.now() - t0);
  console.info(`[world] built in ${api.stats.buildMs} ms — ${meshes.length} meshes, ${Math.round(tris / 1000)}k tris, ${lights.points.length} light points`);
  const off = game.events.on('world:exit', () => { off(); dispose(); });
}

/** After the first GPU upload, drop the CPU-side pixel copies of the big textures (~350 MB at high):
 *  texture-array data and the 4096² atlas canvases.
 *  BLACK-WORLD FIX: when the WebGL context is lost and restored (GPU driver reset / TDR, laptop GPU switch,
 *  memory pressure — and constantly on software GL), three.js re-uploads every texture from its CPU copy.
 *  With the copies gone the texture arrays came back as zeros → every building, road and wall rendered BLACK
 *  for the rest of the session. Now:
 *   - texture arrays: re-decoded from the (HTTP-cached) layer images on 'webglcontextrestored'
 *   - atlases: the pixels move into an ImageBitmap (outside the JS heap) instead of being discarded, so a
 *     re-upload still has data. */
let released = false;
let restoreHooked = false;
function releaseCpuCopies(game: Game, assets: any) {
  if (released) return;
  released = true;
  const R = game.engine.renderer;
  // the uploads are big (two texture arrays + three 4096² atlases, ~350 MB at high): one array LAYER / one atlas
  // per frame instead of all in a single task (that froze the cutscene for a long beat while the world built)
  // (only while the world is staged behind the menu / cutscene; a direct build uploads at once — nothing is shown
  // until the next frame anyway, and a half-uploaded array would render black)
  const sliced = !!game.staging;
  const nextFrame = () => (sliced ? new Promise<void>((r) => setTimeout(r, 16)) : Promise.resolve());
  (async () => {
    for (const t of [assets.tex?.alb, assets.tex?.nra] as (THREE.DataArrayTexture | undefined)[]) {
      if (!t) continue;
      const depth = (t.image as any).depth | 0;
      if (depth > 1 && typeof (t as any).addLayerUpdate === 'function') {
        for (let k = 0; k < depth; k++) {
          // first pass allocates the whole array (texStorage3D) and uploads layer 0; then one layer per frame
          t.addLayerUpdate(k); t.needsUpdate = true;
          R.initTexture(t);
          await nextFrame();
        }
      } else { R.initTexture(t); await nextFrame(); }
      t.onUpdate = null;
      (t.image as any).data = null;
    }
    for (const a of [assets.decals, assets.signs?.atlas, assets.fol?.atlas]) {
      if (!a?.tex) continue;
      // staged: make the ImageBitmap FIRST (off the main thread) and upload that — uploading the 4096² canvas
      // itself read it back synchronously, one long freeze per atlas behind the cutscene
      const cv0 = a.canvas ?? a.tex.image;
      if (sliced && cv0 && 'width' in cv0 && typeof createImageBitmap === 'function' && !(cv0 instanceof ImageBitmap)) {
        try {
          const bmp = await createImageBitmap(cv0, { imageOrientation: a.tex.flipY ? 'flipY' : 'from-image', premultiplyAlpha: a.tex.premultiplyAlpha ? 'premultiply' : 'none', colorSpaceConversion: 'none' } as any);
          a.tex.image = bmp; a.tex.flipY = false; a.tex.needsUpdate = true;
          // 64 MB in one texSubImage2D was a long freeze behind the cutscene: upload in strips, one per frame
          await uploadSliced(R, a.tex, bmp, nextFrame);
          if (cv0 !== bmp) { cv0.width = 1; cv0.height = 1; }
          await nextFrame();
          continue;
        } catch { /* fall through: upload the canvas */ }
      }
      R.initTexture(a.tex);
      await nextFrame();
      const cv = a.canvas ?? a.tex.image;
      if (!cv || !('width' in cv) || typeof createImageBitmap !== 'function') continue;
      // keep the pixels as an ImageBitmap (flip baked in, three can't flip bitmaps), then shrink the canvas
      createImageBitmap(cv, { imageOrientation: a.tex.flipY ? 'flipY' : 'from-image', premultiplyAlpha: a.tex.premultiplyAlpha ? 'premultiply' : 'none', colorSpaceConversion: 'none' } as any)
        .then((bmp) => { a.tex.image = bmp; a.tex.flipY = false; if (cv !== bmp) { cv.width = 1; cv.height = 1; } })
        .catch(() => { /* keep the canvas: a restore can still re-upload it */ });
    }
  })().catch((e) => console.warn('[world] release', e));
  if (!restoreHooked) {
    restoreHooked = true;
    R.domElement.addEventListener('webglcontextrestored', () => {
      // until the layers are decoded again, three must not upload the (released) null data: texSubImage3D(null)
      // is an INVALID_OPERATION and left the arrays empty — allocate only, fill when the pixels are back
      for (const t of [assets.tex?.alb, assets.tex?.nra] as (THREE.DataArrayTexture | undefined)[]) {
        if (t && !(t.image as any).data) (t.source as any).dataReady = false;
      }
      restoreWorldTextures(game).catch((e) => console.warn('[world] restore', e));
    }, false);
  }
}

/** context restored: refill the world texture arrays (their CPU copies were released) and re-upload */
async function restoreWorldTextures(game: Game) {
  if (!preload) return;
  const assets = await preload;
  const tex = assets.tex;
  if (!tex?.alb || (tex.alb.image as any).data) return;
  console.warn('[world] context restored → reloading the world texture arrays');
  const worldMan = await Assets.jsonSafe<any>('textures/world/manifest.json', null);
  const fresh = await loadWorldTextures((tex.alb.image as any).width, worldMan);
  for (const [dst, src] of [[tex.alb, fresh.alb], [tex.nra, fresh.nra]] as const) {
    (dst.image as any).data = (src.image as any).data;
    (dst.source as any).dataReady = true;
    dst.needsUpdate = true;
    dst.onUpdate = () => { dst.onUpdate = null; (dst.image as any).data = null; };
  }
}

/**
 * Shadow-caster budget: every module adds props that cast shadows; small ones (a lime, a tin, a stool) far away
 * add a lot of shadow-pass draws/triangles for shadows nobody can see. Every ~0.5 s a slice of the scene is
 * re-checked: meshes whose single item is small (≤ 0.7 m radius) cast only within SMALL_R metres of the camera,
 * medium ones (≤ 2 m) within MED_R; everything else is left alone. The original flag is kept and restored.
 */
let _triK = 1;
const _sb = { list: [] as THREE.Mesh[], i: 0, t: 0, scene: null as THREE.Scene | null };
const _sbs = new THREE.Sphere();
function shadowBudget(game: Game, cam: THREE.Vector3, force: boolean) {
  const sc = game.scene;
  if (!sc || new URLSearchParams(location.search).get('perfab') === '0') return;
  const q = game.engine.quality;
  const SMALL_R = q === 'low' ? 8 : q === 'medium' ? 11 : 15, MED_R = q === 'low' ? 18 : q === 'medium' ? 24 : 32;
  // rebuild the candidate list every few seconds (props stream in)
  _sb.t -= 1;
  if (_sb.scene !== sc || _sb.t <= 0) {
    _sb.scene = sc; _sb.t = 240; _sb.list = []; _sb.i = 0;
    sc.traverse((o: any) => {
      if (!o.isMesh || o.isSkinnedMesh) return;
      if (o.userData.cast0 === undefined) { if (!o.castShadow) return; o.userData.cast0 = true; }
      _sb.list.push(o);
    });
  }
  const n = _sb.list.length;
  if (!n) return;
  const per = force ? n : Math.max(1, Math.ceil(n / 30));
  for (let k = 0; k < per; k++) {
    if (_sb.i >= n) _sb.i = 0;
    const m: any = _sb.list[_sb.i++];
    if (!m.parent || !m.userData.cast0) continue;
    const g = m.geometry as THREE.BufferGeometry;
    if (!g.boundingSphere) g.computeBoundingSphere();
    const itemR = g.boundingSphere!.radius * (m.isInstancedMesh ? 1 : m.matrixWorld.getMaxScaleOnAxis());
    if (itemR > 2) continue;   // big pieces (world chunks…) keep their own logic
    if (m.isInstancedMesh) { if (!m.boundingSphere) m.computeBoundingSphere(); _sbs.copy(m.boundingSphere).applyMatrix4(m.matrixWorld); }
    else _sbs.copy(g.boundingSphere!).applyMatrix4(m.matrixWorld);
    const d = cam.distanceTo(_sbs.center) - _sbs.radius;
    m.castShadow = d < (itemR <= 0.7 ? SMALL_R : MED_R);
  }
}

function dispose() {
  try { (S?.game?.engine as any).shadowEveryMin = 1; } catch { /* */ }
  DetailCull.clear();
  if (!S) return;
  S.atmo.dispose();
  S.weather.dispose();
  S.dbg?.dispose();
  S = null;
}

const _cam = new THREE.Vector3();
const _lastCull = new THREE.Vector3(1e9, 0, 0);
function frame(game: Game, dt: number) {
  if (!S || S.game.scene !== game.scene || !game.scene) return;
  U.uTime.value += dt;
  const cam = game.camera;
  // cables stay >= ~1 px wide: radius per metre = 1 / (P11 * viewport height)
  const ph = game.engine.renderer.domElement.height || 1080;
  U.uWirePx.value = 0.9 / (Math.max(0.1, (cam as THREE.PerspectiveCamera).projectionMatrix.elements[5]) * ph);
  S.dbg?.update(dt);
  S.atmo.update(dt, cam);
  cam.getWorldPosition(_cam);
  S.weather.update(dt, _cam, S.atmo);
  realPropsFrame(game, dt);
  S.lights.update(_cam, S.atmo.night, dt);
  // perf: deep night the only shadow caster is the faint moon — refresh its shadow map every 3rd frame
  (game.engine as any).shadowEveryMin = S.atmo.night > 0.85 ? 3 : 1;
  drainsFrame(_cam, S.atmo.night, U.uWet.value, S.atmo.hemi.color);
  ARCH.update(_cam);
  U.uWet.value += (((game.g as any).rain ?? 0) - U.uWet.value) * Math.min(1, dt * 0.2);
  // tiny instanced details (pegs, fruit piles, shelf goods …) registered by any module
  // triangle budget (main + shadow passes, last frame): when props push a frame over it, small-detail
  // distances shrink smoothly (down to 55 %), and grow back when there is headroom
  {
    const q = game.engine.quality;
    const budget = q === 'low' ? 3.2e6 : q === 'medium' ? 4.5e6 : q === 'ultra' ? 9e6 : 6e6;
    const tris = game.engine.renderer.info.render.triangles;
    if (tris > 0 && new URLSearchParams(location.search).get('perfab') !== '0') {
      const want = tris > budget ? 0.55 : tris < budget * 0.75 ? 1 : _triK;
      _triK += (want - _triK) * Math.min(1, dt * 0.6);
    }
  }
  DetailCull.scale = (game.engine.quality === 'low' ? 0.65 : game.engine.quality === 'medium' ? 0.85 : game.engine.quality === 'ultra' ? 1.3 : 1) * _triK;
  DetailCull.update(cam, dt);
  // distance-cull small detail meshes — every 8 frames, and immediately when the camera jumped (teleport, respawn,
  // cutscene cut): otherwise whole house rows stayed hidden for 8 frames after a cut (visible pop-in)
  const jumped = _lastCull.distanceToSquared(_cam) > 64;
  shadowBudget(game, _cam, jumped);
  if ((S.frameN++ & 7) === 0 || jumped) {
    _lastCull.copy(_cam);
    const far = game.engine.quality === 'low' ? 60 : game.engine.quality === 'medium' ? 80 : 110;
    for (const m of S.details) {
      const bs = m.geometry.boundingSphere!;
      m.visible = bs.center.distanceTo(_cam) - bs.radius < far;
    }
    // shadow casting only near the player (the sun's shadow box is ~70 m wide anyway)
    for (const m of S.casters) {
      const bs = m.geometry.boundingSphere!;
      m.castShadow = m.visible && bs.center.distanceTo(_cam) - bs.radius < 52;
    }
    // big chunks fade into the haze: cull what the fog hides completely
    const fogFar = Math.min(460, 1.9 / Math.max(0.003, S.atmo.fog.density));   // ≥ 97 % fogged
    for (const m of S.bases) {
      const bs = m.geometry.boundingSphere!;
      m.visible = bs.center.distanceTo(_cam) - bs.radius < fogFar;
    }
  }
}

export default defineModule({
  id: 'world',
  init(game) {
    // the ~100 MB world download starts once the first scene (menu) is up, so it doesn't fight the boot
    let go = false;
    const start = () => { if (go) return; go = true; startPreload(game); preloadHdris(); preloadRealProps(); };
    game.events.on('scene:entered', () => setTimeout(start, 300));
    setTimeout(start, 15000);
  },
  async buildWorld(game) { await buildWorld(game); },
  frame,
  hostUpdate(game, dt) { if (S && S.game === game && game.g.scene === 'world') S.weather.host(dt); },
});
