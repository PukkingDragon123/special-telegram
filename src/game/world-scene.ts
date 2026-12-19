import { optimizeScene, SmallCull, HeavyLod } from '../core/sceneopt';
import { Hitch } from '../core/hitch';
import * as THREE from 'three';
import { LightPool } from '../core/lightpool';
import type { Game } from './game';
import type { SceneDef } from './scenes';
import { Physics } from '../sim/physics';
import { LocalPlayer, playerView } from './player';
import { buildStubWorld } from './stubs/world-stub';
import { Overlay } from '../ui3d/overlay';
import { PauseMenu, loadExtra, applyExtra } from '../modules/menu/pause';
import { Input } from '../core/input';
import { Sound } from '../core/audio';
import { disposeObject } from '../core/util';

/**
 * The gameplay scene: the Thai street world. Every module's buildWorld() runs here (the `world`
 * module builds the map and sets game.world; others add stations, NPC systems, ambience…).
 */
export class WorldScene implements SceneDef {
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(72, innerWidth / innerHeight, 0.04, 900);
  private offs: (() => void)[] = [];
  /** background build (staged during the lobby / casino cutscene) — see stage() */
  private staged: Promise<void> | null = null;
  private stagedDone = false;
  /** the staged build was thrown away (new session / failure): enter() must rebuild */
  aborted = false;

  constructor(private game: Game) {}

  /**
   * Build the whole world WITHOUT showing it: physics, every module's buildWorld, shader programs and texture
   * uploads. Runs while the menu / casino cutscene is on screen (game.staging pauses the world-only module
   * frames and the physics step). enter() then only activates it: no loading screen at the switch.
   */
  stage(): Promise<void> {
    if (!this.staged) {
      this.game.staging = true;
      (window as any).__hpMarks && ((window as any).__hpMarks.stageStart = Math.round(performance.now()));
      this.staged = this.build(true).then(() => { this.stagedDone = true; const m = (window as any).__hpMarks; if (m) m.stageDone = Math.round(performance.now()); },
        (e) => { console.error('[world] staged build failed', e); this.aborted = true; });
    }
    return this.staged;
  }
  get isStaged() { return this.stagedDone; }

  async enter() {
    const game = this.game;
    const t0 = performance.now();
    if (this.staged && !this.aborted) await this.staged;
    { const m = (window as any).__hpMarks; if (m) m.stagedWait = Math.round(performance.now() - t0); }
    if (!this.staged || this.aborted) { this.aborted = false; this.staged = null; await this.build(false); }
    game.staging = false;
    this.activate();
    const marks = (window as any).__hpMarks;
    if (marks) marks.worldSwitchMs = Math.round(performance.now() - t0);
    // compile anything still missing (instant when the staged prewarm already did it)
    await prewarmShaders(game.engine.renderer, this.scene, this.camera, this.stagedDone ? 1500 : 8000);
    // things that finished loading after the staged warm-up (late GLBs, spawned views): upload them a few per
    // frame now, nearest first, instead of on the frame they first come into view
    if (game.scene === this.scene) {
      const near = () => { const me = game.player?.pos; return me ? [me.x, me.y, me.z] : undefined; };
      warmRender(game.engine.renderer, this.scene, this.camera, { budgetMs: 3, near, background: true, tag: 'late', watch: true, alive: () => game.scene === this.scene })
        .catch((e) => console.warn('[world] warm', e));
    }
  }

  /** physics + every module's buildWorld (+ shader prewarm when staging in the background) */
  private async build(background: boolean) {
    const game = this.game;
    // yield between heavy steps so the cutscene / menu keeps animating while the world builds behind it
    const breathe = background ? () => new Promise<void>((r) => setTimeout(r, 16)) : () => Promise.resolve();
    this.scene.name = 'world';
    game.scene = this.scene;
    game.camera = this.camera;
    this.scene.add(this.camera);
    // borrowed lights (flashlight, recipe card) exist from the start at 0: a light appearing mid-game recompiles every lit shader
    LightPool.install(this.scene, this.camera);
    game.physics = await Physics.create();
    game.world = null;
    await breathe();
    const marks = (window as any).__hpMarks ?? {};
    const tw = performance.now();
    // the `world` module (map, game.world) builds first; every other module then STARTS its buildWorld in the usual
    // order (so their synchronous parts run in the same sequence as before) but their asynchronous tails — model
    // downloads, dressing — overlap instead of queueing one after another
    const run = async (m: (typeof game.modules)[number]) => {
      const t = performance.now();
      try { await m.buildWorld!(game); } catch (e) { console.error(`[module ${m.id}] buildWorld failed`, e); }
      marks['bw:' + m.id] = Math.round(performance.now() - t);
    };
    // dependency-aware: a module still waits for the buildWorld of every module it declares in `deps`
    const withBuild = game.modules.filter((m) => m.buildWorld);
    const done = new Map<string, Promise<void>>();
    for (const m of withBuild.filter((x) => x.id === 'world')) { const p = run(m); done.set(m.id, p); await p; }
    for (const m of withBuild) {
      if (done.has(m.id)) continue;
      await breathe();
      const deps = ((m as any).deps as string[] | undefined ?? []).map((d) => done.get(d)).filter(Boolean) as Promise<void>[];
      done.set(m.id, (deps.length ? Promise.all(deps) : Promise.resolve()).then(() => run(m)));
    }
    await Promise.all(done.values());
    marks.buildWorld = Math.round(performance.now() - tw);
    if (!game.world) game.world = buildStubWorld(game);
    if (!background) { HeavyLod.scan(this.scene); while (HeavyLod.pending) HeavyLod.buildSome(true); }
    if (background) {
      // heavy view-independent world:ready work that is safe before the switch (shop interiors …) — modules opt in
      await breathe();
      await game.events.emitAsync('world:built', this.scene);
      // entity views (NPC rigs, items…) get built a few ms per frame by the game loop (views.prepareStep) …
      await breathe();
      game.views.prepare(this.scene);
      while (!game.views.prepareStep(0)) await breathe();
      // modules that decorate prepared views (ink hulls on pets / the cart …) do it now, so the shader warm-up
      // below compiles those materials too instead of the first frames after the wake-up
      await game.events.emitAsync('world:views', this.scene);
      // far LODs of the heavy meshes, behind the cutscene (each one a few ms)
      HeavyLod.scan(this.scene);
      while (HeavyLod.pending) { HeavyLod.buildSome(true); await breathe(); }
      // … then programs + texture uploads for the post-process target, behind the cutscene (compileAsync = no stall)
      await breathe();
      // ?nowarm (headless measuring): skip the one-off warm-up passes (minutes on a software GPU)
      if (new URLSearchParams(location.search).has('nowarm')) return;
      await prewarmShaders(game.engine.renderer, this.scene, this.camera, 180000, true);
      // … and finally DRAW everything once (a few objects per frame, into a 4×4 target): geometry buffers,
      // textures of hidden things, the real program variants (+ their first-use link queries) and the shadow
      // depth programs all happen here instead of in the first seconds of the wake-up
      await breathe();
      const a = game.world?.anchors?.['wake_' + (game.me?.slot ?? 0)] ?? game.world?.anchor?.('player_spawn');
      await warmRender(game.engine.renderer, this.scene, this.camera, { budgetMs: 5, near: a?.p, background: true });
    }
  }

  /** show the (built) world: view, UI, entity views, bodies, the local player */
  private activate() {
    const game = this.game;
    const am = ((window as any).__hpMarks ??= {}); let ta = performance.now();
    const mk = (k: string) => { const n = performance.now(); am['act:' + k] = Math.round(n - ta); ta = n; };
    game.engine.setView(this.scene, this.camera);
    mk('setView');
    game.ui.setScene(this.scene, this.camera);
    game.views.activate(this.scene);
    mk('views');
    game.items.rebuildBodies();
    mk('bodies');

    const player = new LocalPlayer(game, this.camera);
    game.player = player;
    const me = game.me;
    const hasPos = !!me?.p && (me.p[0] !== 0 || me.p[2] !== 0);
    const a = game.world.anchors['wake_' + (me?.slot ?? 0)] ?? game.world.anchor('player_spawn');
    player.spawn(hasPos ? me!.p! : a.p, hasPos ? me!.yaw ?? 0 : a.yaw ?? 0);
    player.setMode('play');
    mk('player');
    Input.onUnlock = () => this.pause(true);
    applyExtra(game, loadExtra());
    // Esc while the pointer is already free (e.g. after closing a dialog) also opens the pause menu
    {
      const onKey = (e: KeyboardEvent) => {
        // only from free play: an Esc that closes a dialog / the book / a choice must not also open the pause menu
        if (e.code !== 'Escape' || this.pauseMenu?.open || Input.locked || this.game.player?.mode !== 'play' || this.game.ui.choosing || (this.game as any).questTalking?.()) return;
        setTimeout(() => this.pause(true), 0);
      };
      window.addEventListener('keydown', onKey);
      this.offs.push(() => window.removeEventListener('keydown', onKey));
    }
    this.offs.push(game.engine.onFrame((f) => player.update(f.dt)));
    mk('misc');
    game.events.emit('world:ready', this.scene);
    mk('worldReadyHandlers');
    // render hygiene (tiny shadow casters off, single-pass double-sided transparents): now, then every 5 s
    // for things that stream in or spawn later
    {
      let t = 0;
      const run = () => {
        try {
          const r = optimizeScene(this.scene, game.engine.quality);
          if (r.dropped || r.single) console.info(`[world] scene opt: ${r.dropped}/${r.casters} tiny shadow casters off, ${r.single} materials single-pass`);
          SmallCull.setQuality(game.engine.quality);
          SmallCull.scan(this.scene);
          HeavyLod.setQuality(game.engine.quality);
          HeavyLod.scan(this.scene);
        } catch (e) { console.warn(e); }
      };
      run();
      let lt = 0;
      this.offs.push(game.engine.onFrame((f) => { t += f.rawDt; if (t > 5) { t = 0; run(); } lt += f.rawDt; if (lt > 0.25) { lt = 0; HeavyLod.buildSome(); } }));
      // after the camera moved for this frame (late), before rendering
      this.offs.push(game.engine.onLate(() => { if (game.scene === this.scene) { SmallCull.update(this.camera); HeavyLod.update(this.camera); } }));
      this.offs.push(() => { SmallCull.reset(); HeavyLod.reset(); });
    }
  }

  /** throw away a staged (never shown) world — e.g. the session changed before the switch */
  discard() {
    const game = this.game;
    this.aborted = true;
    if (game.scene === this.scene) {
      game.events.emit('world:exit', this.scene);
      disposeObject(this.scene);
      game.scene = null;
      game.world = null;
    }
    game.staging = false;
  }

  // ---- pause (Esc / pointer lock lost) → the in-game pause menu (menu/pause.ts; ui4 owns this function)
  private pauseMenu: PauseMenu | null = null;
  private pauseKeyOff: (() => void) | null = null;
  pause(on: boolean) {
    const game = this.game;
    const menu = (this.pauseMenu ??= new PauseMenu(game, () => this.pause(false)));
    if (on === menu.open) return;
    if (on) {
      // dialogs / the recipe book / choices / cutscenes own Esc first: never stack the pause menu on them
      const pl = game.player;
      if (!pl || pl.mode === 'external' || (pl.mode === 'frozen' && !menu.open) || game.ui.choosing || (game as any).questTalking?.()) return;
      pl.setMode('frozen');
      Input.setWantLock(false);
      menu.show();
      if (!game.session.online) game.g.paused = true;
    } else {
      menu.hide();
      game.g.paused = false;
      game.player?.setMode('play');
    }
  }

  async exit() {
    const game = this.game;
    this.pause(false);
    for (const o of this.offs) o();
    this.offs = [];
    Input.onUnlock = null;
    game.interact.clear();
    game.player?.dispose();
    game.player = null;
    game.views.deactivate();
    game.events.emit('world:exit', this.scene);
    disposeObject(this.scene);
    game.scene = null;
    game.world = null;
    Sound.stopAll(0.5);
    Overlay.crosshair(false);
    Input.setWantLock(false);
  }
}

/** The render target the scene is drawn into each frame (post-processing input), or null (canvas). */
export function compileTarget(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget | null {
  return ((renderer as any).__hpScene as THREE.WebGLRenderTarget | undefined) ?? null;
}

/** renderer.compileAsync (KHR_parallel_shader_compile when available) with a time cap. */
export async function prewarmShaders(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera, capMs = 6000, background = false) {
  const t0 = performance.now();
  try {
    // compile for the target the scene really renders into (the composer's linear half-float buffer): compiling
    // against the canvas made three build the sRGB-output variant of every program — never used — while the real
    // variants still compiled mid-game (double the load-time compile work AND the hitches it was meant to avoid)
    const target = compileTarget(renderer);
    const prev = renderer.getRenderTarget();
    // three only compiles VISIBLE objects: distance-culled props, closed interiors, hidden-until-needed meshes
    // would otherwise each link their program (a hitch) the first time they appear. Unhide every non-light
    // object for the compile (lights keep their state: their count is part of every program key).
    const hidden: THREE.Object3D[] = [];
    scene.traverse((o) => { if (!o.visible && !(o as any).isLight) { hidden.push(o); o.visible = true; } });
    renderer.setRenderTarget(target);
    let p: Promise<unknown>;
    try { p = renderer.compileAsync(scene, camera); } finally {
      renderer.setRenderTarget(prev);
      for (const o of hidden) o.visible = false;
    }
    await Promise.race([p, new Promise((r) => setTimeout(r, capMs))]);
  } catch (e) { console.warn('[world] shader prewarm', e); }
  // upload every loaded texture of visible objects now (also behind the fade): no texImage2D + mipmap hitch
  // the first time something turns into view. Time-sliced so the page stays responsive.
  const texs = new Set<THREE.Texture>();
  scene.traverseVisible((o: any) => {
    const ms = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of ms) {
      for (const k in m) { const v = m[k]; if (v && v.isTexture) texs.add(v); }
      const u = m.uniforms;
      if (u) for (const k in u) { const v = u[k]?.value; if (v && v.isTexture) texs.add(v); }
    }
  });
  let n = 0, t1 = performance.now();
  for (const t of texs) {
    if (performance.now() - t0 > capMs * 2) break;
    const img: any = t.image;
    if (!img || (t as any).isRenderTargetTexture || (img.width === undefined && !(t as any).isDataTexture)) continue;
    try { renderer.initTexture(t); n++; } catch {}
    // background (cutscene on screen): ≤ 4 ms of uploads per frame; behind a fade: 30 ms chunks
    if (performance.now() - t1 > (background ? 4 : 30)) { await new Promise((r) => setTimeout(r, background ? 16 : 0)); t1 = performance.now(); }
  }
  const marks = (window as any).__hpMarks;
  if (marks) { marks.prewarmMs = Math.round(performance.now() - t0); marks.prewarmTex = n; }
}

/**
 * Draw every renderable of `scene` once, a slice per frame, into a tiny off-screen target (any render target gives
 * the same program variants as the composer's input buffer: linear output, no tone mapping). Each slice draws
 * light-weight PROXIES (same geometry, material, skeleton, instance buffers and shadow flags) in a small proxy scene
 * that carries the world's environment, fog and copies of its currently-on lights (with 4×4 shadow maps) — so the
 * program keys match the game's exactly, the shadow pass warms the depth programs, and a slice costs only its own
 * objects (no traversal of the whole world, no big shadow-map clears). Uploaded this way: geometry buffers,
 * textures (also of hidden / distance-culled things), programs + their first-use link queries. Objects drawn once
 * are remembered; the list is re-scanned at the end so things that streamed in meanwhile are done too.
 */
const warmed = new WeakSet<object>();
const params_noAsyncWarm = typeof location !== 'undefined' && new URLSearchParams(location.search).has('nowarmasync');
let warmRT: THREE.WebGLRenderTarget | null = null;
const warmCam = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
const proxyScene = new THREE.Scene();
let proxyLightSig = '';
function proxyOf(x: any): THREE.Object3D | null {
  let p: any;
  if (x.isBatchedMesh) return null;
  if (x.isSkinnedMesh) { p = new THREE.SkinnedMesh(x.geometry, x.material); p.bindMode = x.bindMode; if (x.skeleton) p.bind(x.skeleton, x.bindMatrix); }
  else if (x.isInstancedMesh) {
    p = new THREE.InstancedMesh(x.geometry, x.material, 0);
    p.instanceMatrix = x.instanceMatrix; p.instanceColor = x.instanceColor; p.morphTexture = x.morphTexture ?? null; p.count = x.count;
  }
  else if (x.isMesh) p = new THREE.Mesh(x.geometry, x.material);
  else if (x.isLineSegments) p = new THREE.LineSegments(x.geometry, x.material);
  else if (x.isLineLoop) p = new THREE.LineLoop(x.geometry, x.material);
  else if (x.isLine) p = new THREE.Line(x.geometry, x.material);
  else if (x.isPoints) p = new THREE.Points(x.geometry, x.material);
  else if (x.isSprite) p = new THREE.Sprite(x.material);
  else return null;
  if (x.morphTargetInfluences) { p.morphTargetInfluences = x.morphTargetInfluences; p.morphTargetDictionary = x.morphTargetDictionary; }
  p.castShadow = x.castShadow; p.receiveShadow = x.receiveShadow;
  // the shadow pass uses these (alpha-cut foliage / cut-outs have their own depth programs)
  if (x.customDepthMaterial) p.customDepthMaterial = x.customDepthMaterial;
  if (x.customDistanceMaterial) p.customDistanceMaterial = x.customDistanceMaterial;
  p.frustumCulled = false;
  p.matrixAutoUpdate = false; p.matrixWorldAutoUpdate = false;
  p.matrixWorld.copy(x.matrixWorld);
  return p;
}
/** mirror the lights that are ON in the world right now (their count / kind / shadow flags are part of every program key) */
function syncProxyLights(scene: THREE.Scene) {
  const on: THREE.Light[] = [];
  scene.traverseVisible((o: any) => { if (o.isLight) on.push(o); });
  const sig = on.map((l: any) => `${l.type}${l.castShadow ? 's' : ''}${l.map ? 'm' : ''}`).join(',');
  proxyScene.environment = scene.environment;
  (proxyScene as any).environmentIntensity = (scene as any).environmentIntensity ?? 1;
  proxyScene.fog = scene.fog;
  if (sig === proxyLightSig) return;
  proxyLightSig = sig;
  for (const c of [...proxyScene.children]) if ((c as any).isLight) { proxyScene.remove(c); (c as any).shadow?.dispose?.(); }
  for (const l of on as any[]) {
    const c = l.clone(false);
    if (c.shadow) { c.shadow.mapSize.set(4, 4); c.shadow.map = null; }
    proxyScene.add(c);
    if (c.target) proxyScene.add(c.target);
  }
}
/** textures of these objects' materials that were never uploaded (and have data to upload) */
function newTextures(R: THREE.WebGLRenderer, objs: THREE.Object3D[]): THREE.Texture[] {
  const out = new Set<THREE.Texture>();
  const props: any = (R as any).properties;
  for (const x of objs) {
    const mats = (x as any).material;
    for (const m of Array.isArray(mats) ? mats : [mats]) {
      if (!m) continue;
      for (const k in m) {
        const t = (m as any)[k];
        if (!t || !t.isTexture || out.has(t) || t.isRenderTargetTexture || t.isVideoTexture) continue;
        const tp = props.get(t);
        if (tp.__webglInit !== undefined || (tp.__webglTexture !== undefined && tp.__version === t.version)) continue;
        const img = t.image;
        if (t.isCompressedTexture ? !(t.mipmaps && t.mipmaps.length) : !img || (img.width === 0 && !img.data)) continue;
        out.add(t);
      }
    }
  }
  return [...out];
}

export async function warmRender(renderer: THREE.WebGLRenderer, scene: THREE.Scene, _camera: THREE.Camera,
  o: { budgetMs: number; near?: ArrayLike<number> | (() => ArrayLike<number> | undefined); background?: boolean; alive?: () => boolean; tag?: string; watch?: boolean; hiddenR?: number }): Promise<number> {
  if (new URLSearchParams(location.search).has('nowarm')) return 0;
  const t0 = performance.now();
  warmRT ??= new THREE.WebGLRenderTarget(4, 4, { depthBuffer: true });
  const yieldFrame = () => new Promise<void>((r) => setTimeout(r, o.background ? 16 : 0));
  let total = 0, frames = 0, perObj = 0.3, scanEvery = 2500;
  // watch: keep going for the whole session — models that stream in later get compiled (in parallel, no stall)
  // and uploaded while they are still out of view, instead of on the frame they first appear
  for (let pass = 0; o.watch || pass < 4; pass++) {
    if (o.watch && pass >= 2) {
      await new Promise((r) => setTimeout(r, scanEvery));
      if (o.alive && !o.alive()) return total;
    }
    const ts = performance.now();
    scene.updateMatrixWorld();
    const list: THREE.Object3D[] = [];
    // visible things: all of them (they are drawn whenever they are in the frustum). HIDDEN things (distance-culled
    // props, closed interiors…) only within hiddenR of the player / wake spot — the rest is left for later passes
    // as the player comes closer (watch mode prefetches them before they appear), so far-away hidden textures don't
    // all sit in video memory from the start
    const nearP = typeof o.near === 'function' ? o.near() : o.near;
    const np = nearP ? new THREE.Vector3(nearP[0], nearP[1], nearP[2]) : null;
    const hr2 = (o.hiddenR ?? 45) ** 2;
    const wp = new THREE.Vector3();
    const walk = (x: any, vis: boolean) => {
      const v = vis && x.visible;
      if (!x.isLight && !warmed.has(x) && x.material && !(x.isInstancedMesh && x.count === 0)
        && (x.isSprite || ((x.isMesh || x.isLine || x.isPoints) && x.geometry))) {
        if (v || !np) list.push(x);
        else {
          // merged / instanced meshes sit at the origin: use their bounding sphere (centre − radius)
          const bs = x.isInstancedMesh ? x.boundingSphere : x.geometry?.boundingSphere;
          let r = 0;
          if (bs) { wp.copy(bs.center).applyMatrix4(x.matrixWorld); r = bs.radius * x.matrixWorld.getMaxScaleOnAxis(); }
          else wp.setFromMatrixPosition(x.matrixWorld);
          const d = Math.max(0, wp.distanceTo(np) - r);
          if (d * d < hr2) list.push(x);
        }
      }
      const ch = x.children;
      for (let k = 0; k < ch.length; k++) walk(ch[k], v);
    };
    walk(scene, true);
    // a big scene makes the scan itself cost a few ms: back off so it stays a rare blip
    const scanMs = performance.now() - ts;
    scanEvery = scanMs > 4 ? Math.min(20000, scanEvery * 2) : Math.max(2500, scanEvery * 0.8);
    if (!list.length) { if (o.watch) continue; break; }
    if (np) {
      const p = new THREE.Vector3(), n = np;
      const d = new Map<THREE.Object3D, number>();
      for (const x of list) d.set(x, p.setFromMatrixPosition(x.matrixWorld).distanceToSquared(n));
      list.sort((a, b) => d.get(a)! - d.get(b)!);
    }
    let i = 0;
    while (i < list.length) {
      if (o.alive && !o.alive()) return total;
      let tb = performance.now();
      syncProxyLights(scene);
      const n = Math.max(1, Math.min(300, Math.floor(o.budgetMs / Math.max(0.01, perObj))));
      const batch = list.slice(i, i + n); i += n;
      // textures first, ONE per slice of the budget (a batch used to upload all of its textures inside one draw:
      // a run of big GLB / photo textures was a single long task between two frames, the wake-up stutter)
      for (const t of newTextures(renderer, batch)) {
        const ta = performance.now();
        try { renderer.initTexture(t); } catch { /* the draw uploads it */ }
        const now = performance.now();
        if (now - ta >= 8) { const im: any = t.image; Hitch.task(`warm.upload ${im?.width ?? (t.mipmaps as any)?.[0]?.width ?? '?'}x${im?.height ?? (t.mipmaps as any)?.[0]?.height ?? '?'} ${(t.name || (typeof im?.src === 'string' ? im.src.split('/').pop() : im?.constructor?.name) || '').slice(0, 40)}`, now - ta); }
        if (now - tb > o.budgetMs) {
          await yieldFrame();
          if (o.alive && !o.alive()) return total;
          tb = performance.now();
        }
      }
      const proxies: THREE.Object3D[] = [];
      for (const x of batch) { warmed.add(x); const p = proxyOf(x); if (p) { proxies.push(p); proxyScene.add(p); } }
      // programs first, with KHR_parallel_shader_compile (compileAsync): the driver compiles them off the main
      // thread and the draw below then only links/queries finished programs instead of stalling on the compile
      let tw = 0;
      if (!params_noAsyncWarm) {
        const prev = renderer.getRenderTarget();
        let pc: Promise<unknown> | null = null;
        try { renderer.setRenderTarget(warmRT); pc = renderer.compileAsync(proxyScene, warmCam); } catch { /* the draw compiles */ }
        finally { renderer.setRenderTarget(prev); }
        if (pc) { const ta = performance.now(); await Promise.race([pc, new Promise((r) => setTimeout(r, 4000))]); tw = performance.now() - ta; }
        if (o.alive && !o.alive()) { for (const p of proxies) proxyScene.remove(p); return total; }
      }
      const prevTarget = renderer.getRenderTarget(), prevAuto = renderer.shadowMap.autoUpdate, prevNeeds = renderer.shadowMap.needsUpdate;
      const td = performance.now();
      try {
        renderer.setRenderTarget(warmRT);
        renderer.shadowMap.autoUpdate = true;
        renderer.render(proxyScene, warmCam);
      } catch (e) { console.warn('[world] warm render', e); }
      finally {
        renderer.setRenderTarget(prevTarget);
        renderer.shadowMap.autoUpdate = prevAuto; renderer.shadowMap.needsUpdate = prevNeeds;
        for (const p of proxies) proxyScene.remove(p);
      }
      Hitch.task(`warm.draw ${batch.length}`, performance.now() - td);
      total += batch.length; frames++;
      perObj = perObj * 0.6 + ((performance.now() - tb - tw) / batch.length) * 0.4;
      if (i < list.length) await yieldFrame();
    }
    const mk = (window as any).__hpMarks;
    if (mk) mk['warm:' + (o.tag ?? 'staged')] = `${total} objs ${frames} slices ${Math.round(performance.now() - t0)} ms`;
  }
  const marks = (window as any).__hpMarks;
  if (marks) marks['warm:' + (o.tag ?? 'staged')] = `${total} objs ${frames} slices ${Math.round(performance.now() - t0)} ms`;
  return total;
}

export function installWorldScene(game: Game) {
  game.registerView('player', playerView(game));
  game.registerView('item', (e) => game.items.makeView(e));
  game.scenes.register('world', () => new WorldScene(game));
  // PRELOAD: while the casino cutscene plays (session + seed are fixed by then), build the world behind it so the
  // cut to gameplay is instant. ?nostage disables it.
  if (!new URLSearchParams(location.search).has('nostage')) {
    // start once the session (and so the world seed) is known and the player sits in the menu / casino cutscene
    const maybeStage = (delay: number) => setTimeout(() => {
      const n = game.scenes.currentName;
      if ((n === 'menu' || n === 'casino') && !game.scene && game.localPlayerId >= 0) game.scenes.prestage('world');
    }, delay);
    game.events.on('scene:entered', (name: string) => { if (name === 'casino') maybeStage(1200); else if (name === 'menu') maybeStage(4000); });
    // a new session (host / join / leave) invalidates a staged world (new State, new seed) → rebuild for the new one
    game.events.on('net:session', () => { game.scenes.dropStaged(); maybeStage(5000); });
    game.events.on('net:welcome', () => maybeStage(3000));
  }
}
