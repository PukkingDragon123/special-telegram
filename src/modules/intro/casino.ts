import * as THREE from 'three';
import type { Game } from '../../game/game';
import type { SceneDef } from '../../game/scenes';
import type { Ent } from '../../sim/state';
import { Assets } from '../../core/assets';
import { Sound, SoundHandle } from '../../core/audio';
import { Input } from '../../core/input';
import { F } from '../../core/fonts';
import { params } from '../../core/util';
import { Overlay } from '../../ui3d/overlay';
import { Voice } from '../../core/voice';
import { buildCasino, CasinoSet, makeBottle, makeGlass, ROULETTE, SLOTS_POS, TABLE_Y } from './casino-set';
import { Chips, Particles, makeCard } from './casino-fx';
import { CASINO } from './lines';
import { CineCam, Menace, ScreenFX, CINE_LINES, SHOUT, animPicker, path } from './casino-cine';
import { buildCasinoGags, coatTail, GagSet } from './casino-gags';
import { RigWorld } from '../characters/rig';
import { clamp01, ease, key, lerp, play, smooth, suitLook } from './util';
import { PokerGame, planSeats, seat as pokerSeat, REGULARS, BOSS, HERO_STACK, type PokerPlayer } from '../poker/poker';

/* ============================================================================================
 * Scene 'casino' — the ~50 s slow-motion intro cutscene (skippable: hold Space / E).
 * Every peer plays the same timeline locally; the host publishes its clock in g.casinoT so late
 * or slow peers jump ahead, and ends it with g.introStep='wake', g.scene='world'.
 * ========================================================================================== */

const yawTo = (dx: number, dz: number) => Math.atan2(-dx, -dz);
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

interface Actor {
  rig: any;
  root: THREE.Group;
  pid?: number;
  slot?: number;
  props: THREE.Object3D[];
  move?: { from: THREE.Vector3; to: THREE.Vector3; t: number; dur: number };
  speed: number;
  hold?: number;
}

interface Beat {
  name: string;
  at: number;
  dur: number;
  enter?(): void;
  tick?(k: number, dt: number, raw: number): void;
  cam(k: number, t: number): void;
}

export const CASINO_LEN = 54.2;
/** the playable poker hand starts where the 'bet' beat was */
const POKER_AT = 12.8;

export class CasinoScene implements SceneDef {
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, 0.03, 120);
  fade = true;
  private set!: CasinoSet;
  private chips!: Chips;
  private parts!: Particles;
  private players: Actor[] = [];
  private extras: Actor[] = [];
  private dealer!: Actor;
  private croupier!: Actor;
  private waitress!: Actor;
  private beats: Beat[] = [];
  private bi = -1;
  private t = 0;
  private ready = false;
  private done = false;
  private last = performance.now();
  private skipHold = 0;
  private skipEl: HTMLDivElement | null = null;
  private music: SoundHandle | null = null;
  private amb: SoundHandle | null = null;
  private loops: SoundHandle[] = [];
  private envTex: THREE.Texture | null = null;
  private look = new THREE.Vector3();
  private focus = new THREE.Vector3();
  private dof = 0;
  private slow = 1;
  private slowTarget = 1;
  private cards: THREE.Group[] = [];
  private stacks: Record<string, THREE.Group> = {};
  private wheelW = 0;
  private ballA = 0;
  private ballW = 0;
  private ballR = 0.385;
  private ballSettled = false;
  private shake = 0;
  private caBase = new THREE.Vector2(0.00055, 0.00045);
  private pubT = 0;
  private offFrame: (() => void) | null = null;
  private cine = new CineCam();
  private menace = new Menace();
  private fx: ScreenFX | null = null as any;
  private freezeUntil = -1;
  private ambientCamWas = true;
  private posesAt: { a: Actor; t: number; pose: string; side: number; done?: boolean }[] = [];
  private walkWaitress: ((dt: number) => void) | null = null;
  // homage gags: the tall coat guy in the back, the slap-drama couple by the karaoke, parody posters
  private gags: GagSet | null = null;
  private coat: Actor | null = null;
  private drama: [Actor, Actor] | null = null;
  private gagBeat = '';
  // the playable poker hand (src/modules/poker) that replaces the old card cutscene at the 'bet' beat
  private poker: PokerGame | null = null;
  private pokerState: 'wait' | 'on' | 'done' | 'off' = params.get('poker') === '0' ? 'off' : 'wait';
  private pokerSeats: (PokerPlayer | null)[] = [];
  private pokerNpcs: Actor[] = [];
  private pokerHero = 2;
  private tableDrinks: THREE.Group | null = null;
  /** table talk lines on screen (max 2: older ones close) */
  private pokerTalk: { close(): void; readonly alive: boolean }[] = [];
  /** look settings swapped out while the hand is played (restored at the cut to the bar) */
  private pokerPost: { bloom: number; fog: number; key: number } | null = null;
  private gagT = 0;
  private sighT = 6;
  private dramaT = 0;
  private dramaPhase = 0;

  constructor(private game: Game) {}

  // ------------------------------------------------------------------ lifecycle

  async enter() {
    const game = this.game;
    const s = this.scene;
    s.name = 'casino';
    s.background = new THREE.Color(0x0c0605);
    s.fog = new THREE.FogExp2(0x1c0c06, 0.016);
    s.add(this.camera);
    game.engine.setView(s, this.camera);
    game.ui.setScene(s, this.camera);
    const post = game.engine.post;
    post.setLook('casino', 1);
    post.setDOF(false);
    post.fade = 0;
    this.caBase.copy(post.ca.offset);
    if (game.isHost) { game.g.introStep = 'casino'; game.g.phase = 'intro'; game.g.casinoT = 0; game.g.skipVotes = []; }

    this.set = buildCasino();
    s.add(this.set.root);
    this.gags = buildCasinoGags();
    s.add(this.gags.root);
    this.chips = new Chips();
    s.add(this.chips.group);
    this.parts = new Particles();
    s.add(this.parts.group);
    s.add(this.menace.group);
    this.fx = new ScreenFX();
    // no idle "glance at the camera" from extras while we frame shots
    this.ambientCamWas = RigWorld.ambientCam;
    RigWorld.ambientCam = false;
    try {
      const hdr = await Promise.race([Assets.hdr('hdri/interior_warm_casino_1k.hdr'), new Promise<null>((r) => setTimeout(() => r(null), 6000))]);
      if (hdr) {
        const pm = new THREE.PMREMGenerator(game.engine.renderer);
        this.envTex = pm.fromEquirectangular(hdr as THREE.Texture).texture;
        pm.dispose();
        (hdr as THREE.Texture).dispose();
        s.environment = this.envTex;
        (s as any).environmentIntensity = 0.7;
      }
    } catch (e) { console.warn('[intro] casino hdri', e); }

    this.cast();
    this.castPoker();
    this.props();
    this.buildBeats();
    Overlay.letterbox(true);
    Overlay.crosshair(false);
    Input.setWantLock(false);
    Sound.preload(['casino_ambience_loop', 'casino_lounge', 'slowmo_whoosh', 'slowmo_dramatic', 'crowd_cheer', 'cheers_glass_clink', 'champagne_pop', 'chips_clatter', 'card_shuffle', 'heartbeat_slow', 'roulette_spin', 'slot_win', 'sad_trombone', 'record_scratch', 'hiccup', 'body_thud', 'wow_crowd', 'crowd_aww', 'lose_sting', 'bass_boom']);
    // voiced subtitle + shout takes: fetch + decode ahead of their beats
    { const th: string[] = []; const walk = (v: any) => { if (!v) return; if (typeof v === 'function') { for (let n = 1; n <= 4; n++) walk(v(n)); } else if (Array.isArray(v)) v.forEach(walk); else if (typeof v === 'object') { if (typeof v.th === 'string') th.push(v.th); else Object.values(v).forEach(walk); } };
      walk(CINE_LINES); walk(SHOUT); Voice.load().then(() => Voice.prefetch(th)); }
    // the world that follows (03:00 wake-up): its ambience beds, night sounds and the tutorial's voiced lines decode
    // in the background now, one at a time, instead of all landing at once when the player opens their eyes
    setTimeout(() => {
      import('../life/sounds').then(({ sk }) => Sound.warm(['amb_night', 'amb_crickets', 'amb_traffic', 'amb_market', 'amb_chatter', 'amb_tv', 'amb_wind',
        'crickets', 'night_insects', 'dog_bark_far', 'snore_loop', 'yawn', 'gasp', 'footstep', 'coin_on_table', 'coin_clink'].map((n) => sk(n) || n))).catch(() => {});
      import('./lines').then((L) => { const th: string[] = []; const walk = (v: any) => { if (!v) return; if (typeof v === 'function') { for (let n = 1; n <= 4; n++) { try { walk(v(n)); } catch { /* */ } } } else if (Array.isArray(v)) v.forEach(walk); else if (typeof v === 'object') { if (typeof v.th === 'string') th.push(v.th); else Object.values(v).forEach(walk); } };
        for (const k of ['WAKE', 'SNEAK', 'CAUGHT', 'DEAL', 'PAY', 'MONO']) walk((L as any)[k]);
        Voice.load().then(() => Voice.prefetch(th)); }).catch(() => {});
    }, 4000);
    this.amb = Sound.loop(key('casino_ambience_loop', 'crowd_chatter_loop'), { vol: 0.55, bus: 'amb' });
    this.music = Sound.play(key('casino_lounge'), { loop: true, bus: 'music', vol: 0.8, offset: 0 });
    this.makeSkipHint();
    this.last = performance.now();
    this.offFrame = game.engine.onFrame((f) => this.frame(f.rawDt));
    // warm up: the first update places the camera before the curtain lifts
    this.t = Math.max(0, Number(params.get('casinoT')) || 0); this.bi = -1;
    this.ready = true;
    this.frame(0);
    if (params.get('intro') && game.isHost) setTimeout(() => this.finish(), 50); // ?intro=<step>: test the world part
  }

  exit() {
    const game = this.game;
    this.ready = false;
    this.poker?.dispose(); this.poker = null;
    if (this.pokerPost) { game.engine.post.bloom.intensity = this.pokerPost.bloom; this.pokerPost = null; }   // skipped mid-hand
    for (const hd of this.pokerTalk) hd.close();
    this.pokerTalk = [];
    this.offFrame?.();
    game.engine.timeScale = 1;
    Sound.timeScale = 1;
    const post = game.engine.post;
    post.setDOF(false);
    post.fade = 0;
    post.ca.offset.copy(this.caBase);
    Overlay.letterbox(false);
    Overlay.clearSubtitle();
    this.skipEl?.remove();
    this.skipEl = null;
    this.music?.stop(0.4); this.amb?.stop(0.4);
    for (const l of this.loops) l.stop(0.2);
    RigWorld.ambientCam = this.ambientCamWas;
    this.cine.restoreAll();
    Voice.stopAll(0.3);
    this.menace.dispose();
    this.fx?.dispose(); this.fx = null;
    for (const a of [...this.players, ...this.extras]) { try { a.rig.dispose(); } catch {} }
    this.chips.dispose();
    this.parts.dispose();
    this.set.dispose();
    this.gags?.dispose(); this.gags = null;
    this.envTex?.dispose();
    this.scene.traverse((o: any) => o.geometry?.dispose?.());
  }

  update() { /* driven by our own onFrame (needs real dt for pacing) */ }

  // ------------------------------------------------------------------ cast

  private addActor(look: any, p: THREE.Vector3, yaw: number, anim = 'idle', extra = true, hero = false): Actor {
    // heroes (players + staff in close-ups): 'high' paints their atlas synchronously, so they never show the
    // unpainted skin-coloured placeholder ("naked mannequin") for the first seconds or after a face swap
    const rig = this.game.chars.create(look, { castShadow: true, ...(hero ? { lod: 'high' } : {}) } as any);
    const root = new THREE.Group();
    root.add(rig.root);
    root.position.copy(p);
    root.rotation.y = yaw;
    this.scene.add(root);
    rig.play(anim as any, { loop: true, fade: 0 });
    const a: Actor = { rig, root, props: [], speed: 0 };
    if (extra) this.extras.push(a);
    return a;
  }

  /** Card-table spot i of n (arc on the players' side), facing the dealer. */
  private tableSpot(i: number, n: number) {
    const span = Math.min(0.42, 0.14 * (n - 1));
    const a = Math.PI / 2 + (n === 1 ? 0 : span * Math.PI * (0.5 - i / (n - 1)));
    const x = Math.cos(a) * 1.7, z = -0.55 + Math.sin(a) * 1.66;
    return { p: V(x, 0, z), yaw: yawTo(-x, -0.55 - z) };
  }

  /** Where player i of n starts the night: in the corridor behind the archway, walking in. */
  private walkStart(i: number, n: number) { return V((i - (n - 1) / 2) * 0.66, 0, -16.2 + (i % 2) * 0.35); }

  private cast() {
    const game = this.game;
    const chars = game.chars;
    let pls = game.players();
    if (!pls.length) pls = [{ id: -1, slot: 0, look: null } as any];
    const n = pls.length;
    pls.forEach((pl: Ent, i: number) => {
      const slot = pl.slot ?? i;
      const base = pl.look ?? chars.playerLook(slot);
      const a = this.addActor(suitLook(base, slot), this.walkStart(i, n), Math.PI, 'idle', false, true);
      a.pid = pl.id; a.slot = slot;
      a.speed = 1.25;
      this.players.push(a);
    });
    const look = (arch: string, seed: number, over: any = {}) => ({ ...chars.randomLook(arch, seed), ...over });
    // dealer & croupier: dove-grey shirts (pure white blew out under the table spot), black slacks
    const staff = { top: { id: 'dress_shirt', color: '#c4beb2' }, bottom: { id: 'slacks', color: '#1d1d1f' }, shoes: { id: 'leather', color: '#1a1512' }, acc: [] };
    this.dealer = this.addActor(look('office_worker_f', 11, staff), V(0, 0, -1.05), Math.PI, 'idle', true, true);
    this.croupier = this.addActor(look('office_worker_m', 23, staff), V(ROULETTE.x + 0.3, 0, ROULETTE.z - 1.0), Math.PI, 'idle', true, true);
    // onlookers behind the players (well clear of the camera orbit around the table)
    this.addActor(look('karaoke_uncle', 5), V(-2.7, 0, 2.9), yawTo(2.7, -3.3), 'idle');
    this.addActor(look('auntie_vendor', 9, { top: { id: 'shirt_satin', color: '#a8202e' } }), V(2.6, 0, 3.0), yawTo(-2.6, -3.4), 'idle');
    // roulette regulars (ends of the table, facing it)
    this.addActor(look('gangster_lite', 31), V(ROULETTE.x - 2.2, 0, ROULETTE.z + 0.2), -Math.PI / 2 + 0.25, 'idle');   // clear of the wheel bowl
    this.addActor(look('tourist_backpacker', 41, { acc: [] }), V(ROULETTE.x + 2.05, 0, ROULETTE.z + 0.3), Math.PI / 2 - 0.3, 'idle');
    // slot players (seated on the machines' stools)
    for (const [idx, seed, arch] of [[2, 51, 'old_lady'], [5, 52, 'karaoke_uncle'], [10, 53, 'housewife']] as [number, number, string][]) {
      const s = SLOTS_POS[idx];
      if (!s) continue;
      const p = V(s.p[0] + Math.sin(s.yaw) * 0.95, 0, s.p[2] + Math.cos(s.yaw) * 0.95);
      const a = this.addActor(look(arch, seed), p, s.yaw, 'sit');   // facing the machine (they used to sit with their backs to it)
      a.rig.setPosture?.('sit');
      a.rig.seat = 0.66;
    }
    this.addActor(look('security_guard', 61), V(3.9, 0, -11.2), 0.2, 'stand_cool');
    this.waitress = this.addActor(look('office_worker_f', 71, { top: { id: 'blouse_office', color: '#1d1d1f' }, bottom: { id: 'skirt', color: '#1d1d1f' } }), V(10, 0, 3), -Math.PI / 2);
    // background homage: a very tall guy in a long dark coat + black cap, holding a menacing stand pose all night
    this.coat = this.addActor(look('office_worker_m', 81, {
      height: 1.93, top: { id: 'suit_black', color: '#1b1d26' }, bottom: { id: 'slacks', color: '#1b1d26' }, shoes: { id: 'leather', color: '#121212' },
      acc: ['cap_black', 'gold_chain'], physique: { muscle: 0.85, shoulders: 0.8, belly: 0.3 },
    }), V(9.6, 0, -5.2), yawTo(-9.6, 5.2), 'cine_menace');   // by the end of the bar, clear of the column at (7.5, -6.5)
    try { this.coat.rig.attach('hip').add(coatTail()); } catch { /* no hip attach: suit only */ }
    // a prime-time slap-drama couple arguing by the wall
    const wife = this.addActor(look('auntie_vendor', 91, { top: { id: 'shirt_satin', color: '#c8287a' } }), V(7.3, 0, 7.7), yawTo(0.8, 0), 'angry');
    const hub = this.addActor(look('office_worker_m', 92), V(8.1, 0, 7.7), yawTo(-0.8, 0), 'sad');
    this.drama = [wife, hub];
    const tray = makeBottle('champagne');
    tray.rotation.set(-0.15, 0, 0); tray.position.set(0, -0.04, 0.02);
    this.waitress.rig.attach('hand_r').add(tray);
  }

  private props() {
    // pot & bets
    const st = this.stacks;
    st.pot1 = this.chips.stack(V(-0.28, TABLE_Y + 0.03, -0.42), 14, 1, 3);
    st.pot2 = this.chips.stack(V(0.18, TABLE_Y + 0.03, -0.42), 12, 0, 3);
    const n = this.players.length;
    this.players.forEach((_, i) => {
      // in front of the player's table spot (they only walk up to it later)
      const sp = this.tableSpot(i, n).p;
      st['bet' + i] = this.chips.stack(V(sp.x * 0.68, TABLE_Y, -0.55 + (sp.z + 0.55) * 0.68), 6 + i * 2, (i + 2) % 4, 1);
    });
    st.rouletteBank = this.chips.stack(V(ROULETTE.x + 0.95, ROULETTE.y, ROULETTE.z - 0.45), 16, 3, 6);
    // two cards face down in front of the dealer
    for (let i = 0; i < 2; i++) {
      const c = makeCard(i);
      c.position.set(-0.05 + i * 0.075, TABLE_Y + 0.002, -0.1);
      c.rotation.set(0, 0.06 * (i ? 1 : -1), Math.PI);
      this.scene.add(c);
      this.cards.push(c);
    }
    // drinks on the table (on the felt, clear of the arm rail)
    const drinks = new THREE.Group();
    drinks.position.set(0.66, TABLE_Y, 0.12);
    const kinds = ['singha', 'chang', 'sangsom', 'wine', 'leo'];
    kinds.forEach((k, i) => { const b = makeBottle(k); b.position.set((i % 3) * 0.1 - 0.1, 0, Math.floor(i / 3) * 0.1); b.rotation.y = 0.4 + i; drinks.add(b); });
    const g1 = makeGlass('beer'); g1.position.set(-0.25, 0, 0.05); drinks.add(g1);
    const g2 = makeGlass('wine'); g2.position.set(-0.2, 0, 0.16); drinks.add(g2);
    drinks.rotation.y = -0.5;
    this.scene.add(drinks);
    this.tableDrinks = drinks;
  }

  /** Put a prop in the right hand. Bottles/glasses are authored base-down: tip them so they sit in a fist. */
  private holdProp(a: Actor | undefined, obj: THREE.Object3D | null, rot: [number, number, number] = [0, 0, 0], off: [number, number, number] = [0, -0.06, 0.03]) {
    if (!a) return;
    for (const p of a.props) p.removeFromParent();
    a.props = [];
    if (!obj) return;
    obj.rotation.set(...rot);
    obj.position.set(...off);
    a.rig.attach('hand_r').add(obj);
    a.props.push(obj);
  }

  // ------------------------------------------------------------------ helpers

  private shot(from: THREE.Vector3, to: THREE.Vector3, lookA: THREE.Vector3, lookB: THREE.Vector3, fovA = 42, fovB = fovA, roll = 0, e = ease) {
    const cam = this.camera;
    return (k: number) => {
      const q = e(clamp01(k));
      cam.position.lerpVectors(from, to, q);
      this.look.lerpVectors(lookA, lookB, q);
      this.aim(lerp(fovA, fovB, q), roll);
    };
  }

  /** Point the camera at this.look with a fov and roll (called by every shot every frame). */
  private aim(fov: number, roll = 0) {
    const cam = this.camera;
    cam.up.set(0, 1, 0);
    cam.lookAt(this.look);
    if (roll) cam.rotateZ(roll);
    cam.fov = fov; cam.updateProjectionMatrix();
    this.focus.copy(this.look);
  }

  /** A cut inside a beat: sub-shots over k ranges. */
  private cuts(list: [number, (k: number) => void][]) {
    return (k: number) => {
      for (let i = list.length - 1; i >= 0; i--) if (k >= list[i][0]) { const a = list[i][0], b = list[i + 1]?.[0] ?? 1; list[i][1]((k - a) / Math.max(1e-4, b - a)); return; }
    };
  }

  /** cutscene subtitle + its voiced take (narrator: deep, in the casino hall) */
  private sub(t: { th: string; en?: string }, sec = 3.2) {
    const v = Voice.say(t.th, { rate: 0.9, fx: 'hall', channel: 'casino-sub' });
    Overlay.subtitle(t.th, t.en, v ? Math.max(sec, v.duration + 0.4) : sec);
  }

  private center() {
    const c = V(0, 0, 0);
    for (const a of this.players) c.add(a.root.position);
    return c.multiplyScalar(1 / Math.max(1, this.players.length));
  }

  private head(a: Actor, out = new THREE.Vector3()) {
    return a.rig.headWorld ? a.rig.headWorld(out) : out.copy(a.root.position).add(V(0, 1.62, 0));
  }

  private expr(a: Actor | undefined, e: string, hold?: number) { try { a?.rig.setExpression?.(e, hold ? { hold } : undefined); } catch {} }

  /** Hard freeze frame (animation time stops; the cutscene clock keeps running). */
  private freeze(sec: number) { this.freezeUntil = this.t + sec; this.slow = 0.012; }

  private buildBeats() {
    const P = this.players;
    const n = P.length;
    const W = this.waitress;
    const fired = new Set<string>();
    const once = (id: string, fn: () => void) => { if (!fired.has(id)) { fired.add(id); fn(); } };
    const pick = animPicker((this.game.chars as any).anims?.());
    const anim = (a: Actor, name: string, loop = true, fade = 0.3) => a?.rig.play(name as any, { loop, fade });
    const face = (a: Actor, f: string | null) => a?.rig.setFace?.(f as any);
    const R = ROULETTE;
    const wc = this.set.wheelCenter;
    const cine = this.cine;
    const rnd = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];
    const shoutAt = (a: Actor | undefined, lines: { th: string; en?: string }[], expr?: string) => {
      if (!a) return;
      this.bubble(a, rnd(lines));
      if (expr) this.expr(a, expr, 1.4);
      try { a.rig.setTalking?.(true); } catch {}
      setTimeout(() => { try { a.rig.setTalking?.(false); } catch {} }, 1300);
    };
    // walking in (open + walk beats): straight through the archway, the last guy stumbles on the carpet edge
    const walkIn = (dt: number, k: number, beat: 'open' | 'walk') => {
      P.forEach((a, i) => {
        const tripper = beat === 'walk' && i === n - 1 && n > 1;
        if (tripper && k > 0.42) once('trip', () => {
          anim(a, pick('get_slapped'), false, 0.06); a.speed = 0.25; play('body_thud', { vol: 0.5, pitch: 1.3 });
          cine.snap(0.78, 0.5); shoutAt(a, SHOUT.trip, 'shocked');
        });
        if (tripper && k > 0.6) once('trip2', () => { anim(a, 'idle', true, 0.35); a.speed = 1.55; });
        const sp = a.speed;
        a.root.position.z += sp * dt;
        a.root.rotation.y = Math.PI;
        a.rig.setMove(sp);
      });
    };

    this.beats = [
      {
        name: 'open', at: 0, dur: 4.6,
        enter: () => { this.slowTarget = 1; this.dof = 0; cine.handheld = 0.15; P.forEach((a) => anim(a, 'idle')); },
        tick: (k, dt) => { walkIn(dt, k, 'open'); if (k > 0.12) once('s0', () => this.sub(CINE_LINES.open, 3.6)); },
        // crane down from the coffers to the archway the guys are walking through
        cam: (k) => {
          const q = ease(k);
          const pth = path([V(-6.2, 4.3, 7.5), V(-4.6, 3.1, 5.4), V(-2.6, 1.9, 3.6), V(-1.6, 1.45, 2.4)]);
          pth(q, this.camera.position);
          this.look.lerpVectors(V(0, 3.4, -9), V(0, 1.2, -8.5), q);
          this.aim(lerp(48, 34, q));
        },
      },
      {
        name: 'walk', at: 4.6, dur: 4.4,
        enter: () => {
          this.dof = 1; cine.handheld = 0.4;
          // late peers / jumps: start the walk where the open beat would have left them
          if (this.center().z < -11.5) P.forEach((a, i) => { a.root.position.z = this.walkStart(i, n).z + 5.75; });
        },
        tick: (k, dt) => {
          if (k > 0.06) { this.slowTarget = 0.5; once('w0', () => { play('slowmo_whoosh', { vol: 0.7 }); this.sub(CINE_LINES.walk(n), 3.4); }); }
          walkIn(dt, k, 'walk');
        },
        // low tracking hero shot, walking backwards in front of them
        cam: (k) => {
          const c = this.center();
          this.camera.position.set(c.x + 0.35, 0.5 + k * 0.08, c.z + 3.1 - k * 0.25);
          this.look.set(c.x, 1.3, c.z);
          this.aim(lerp(40, 34, ease(k)));
        },
      },
      {
        // homage to the dramatic "standing pose" panels of 80s/90s action manga
        name: 'pose', at: 9.0, dur: 3.8,
        enter: () => {
          this.slowTarget = 1;
          const POSES = ['cine_point', 'cine_twist', 'cine_lean', 'cine_menace'];
          const FALL = ['point', 'stand_cool', 'celebrate', 'angry'];
          P.forEach((a) => { a.speed = 0; a.rig.setMove(0); });
          // line up (tiny corrections only — they were already walking in a row; snap if we jumped here)
          const c = this.center();
          if (Math.abs(c.z + 7.4) > 0.9) c.z = -7.4;
          P.forEach((a, i) => { a.root.position.x = c.x + (i - (n - 1) / 2) * 0.72; a.root.position.z = c.z + (i % 2 ? 0.25 : -0.1); a.root.rotation.y = Math.PI + (i - (n - 1) / 2) * 0.12; });
          this.fx.flash(0.1);
          this.fx.duotone(true);
          this.fx.focusLines(true, 'focus');
          play('bass_boom', { vol: 0.9 }); play('slowmo_whoosh', { vol: 0.6, pitch: 0.8 });
          this.music?.setVolume(0.3, 0.3);
          P.forEach((a, i) => {
            const s = (a.slot ?? i) % 4;
            this.posesAt.push({ a, t: 0.12 + i * 0.13, pose: pick(POSES[s], FALL[s]), side: i < n / 2 ? -1 : 1 });
          });
          cine.dutch(-0.16);
          cine.handheld = 0.2;
          this.dof = 0;
        },
        tick: (k) => {
          for (const p of this.posesAt) {
            if (k >= p.t && !p.done) {
              p.done = true;
              anim(p.a, p.pose, true, 0.12);
              this.expr(p.a, 'smug');
              cine.snap(0.86, 0.42);
              play('bass_boom', { vol: 0.45, pitch: 1.4 });
              const a = p.a;
              const tmp = new THREE.Vector3();
              this.menace.emit(() => this.head(a, tmp).clone().add(V(0, 0.1, 0)), p.a.slot! % 2 ? 'do' : 'go', 2.6, p.side);
            }
          }
          if (k > 0.55) once('poseSub', () => { this.sub(CINE_LINES.poseN(n), 2.4); cine.crash(0.8, 1.4, 0.35); });
          if (k > 0.93) once('poseEnd', () => this.menace.stop());
        },
        // worm's-eye low angle, dutch tilt, slow push
        cam: (k) => {
          const c = this.center();
          this.camera.position.set(c.x + 0.25 - k * 0.3, 0.4, c.z + 3.9 - k * 0.45);
          this.look.set(c.x, 1.32, c.z);
          this.aim(lerp(48, 42, ease(k)));
          this.focus.set(c.x, 1.4, c.z);
        },
      },
      {
        name: 'bet', at: 12.8, dur: 5.2,
        enter: () => {
          this.slowTarget = 1;
          this.fx.duotone(false); this.fx.focusLines(false);
          this.menace.clear();
          cine.dutch(0); cine.handheld = 0.3;
          this.music?.setVolume(0.8, 0.6);
          P.forEach((a, i) => { const sp = this.tableSpot(i, n); a.root.position.copy(sp.p); a.root.rotation.y = sp.yaw; a.speed = 0; a.rig.setMove(0); anim(a, 'idle', true, 0.4); this.expr(a, 'determined'); });
          play('card_shuffle', { vol: 0.7 });
          this.loops.push(play('heartbeat_slow', { vol: 0.8 }));
          this.dof = 1;
          cine.pushIn(0.16, 1.8);
        },
        tick: (k) => {
          once('s2', () => this.sub(CINE_LINES.bet, 3.4));
          // bets slide into the circles
          P.forEach((_, i) => {
            const g = this.stacks['bet' + i];
            if (!g) return;
            if (!g.userData.from) g.userData.from = g.position.clone();
            const to = g.userData.from.clone().lerp(V(0, TABLE_Y, -0.55), 0.18);
            g.position.lerpVectors(g.userData.from, to, smooth(0.05, 0.28, k));
          });
          if (k > 0.1) once('chip', () => play('chips_clatter', { vol: 0.7 }));
          const flip = (c: THREE.Group, a: number, b: number) => {
            const q = smooth(a, b, k);
            c.rotation.z = Math.PI * (1 - q);
            c.position.y = TABLE_Y + 0.002 + Math.sin(Math.PI * q) * 0.07;
          };
          flip(this.cards[0], 0.36, 0.5);
          if (k > 0.36) once('f1', () => { play('card_shuffle', { vol: 0.4, pitch: 1.6 }); anim(this.dealer, 'give', false); cine.pushIn(0, 0.1); });
          if (k > 0.6) { this.slowTarget = 0.35; once('f2', () => { play('slowmo_whoosh', { vol: 0.5, pitch: 1.2 }); anim(this.dealer, 'give', false); cine.pushIn(0.28, 2.2); }); }
          flip(this.cards[1], 0.64, 0.95);
          if (k > 0.95) once('ace', () => cine.snap(0.75, 0.4));
        },
        cam: this.cuts([
          // over the OUTER shoulder of the end guy (away from his mates): the dealer's hands, slow push
          [0, (q) => {
            const a = P[0], y = a.root.rotation.y;
            const f = V(-Math.sin(y), 0, -Math.cos(y)), r = V(-f.z, 0, f.x);
            const out = n > 1 && a.root.position.x < 0 ? -1 : 1;   // P[0] is the leftmost guy: his left shoulder
            this.camera.position.copy(a.root.position).addScaledVector(f, -1.02 + q * 0.12).addScaledVector(r, 0.42 * out).add(V(0, 1.86 - q * 0.05, 0));
            this.look.set(0, 0.95, -0.4);
            this.aim(38);
            this.focus.set(0, 1.0, -0.6);
          }],
          // overhead on the felt: the cards dead centre
          [0.32, this.shot(V(0.03, 1.5, 0.02), V(0.0, 1.3, -0.04), V(-0.01, TABLE_Y, -0.09), V(-0.01, TABLE_Y, -0.1), 34, 30, 0.12)],
          // card-level extreme close-up
          [0.58, this.shot(V(0.42, 0.9, 0.42), V(0.3, 0.86, 0.3), V(0.0, 0.8, -0.1), V(0.03, 0.79, -0.1), 30, 26)],
        ]),
      },
      {
        name: 'win', at: 18.0, dur: 3.0,
        enter: () => {
          this.slowTarget = 1;
          for (const l of this.loops) l.stop(0.3);
          this.loops = [];
          play('crowd_cheer', { vol: 1 }); play('slot_win', { vol: 0.7 }); play('bass_boom', { vol: 0.5 });
          P.forEach((a) => { anim(a, 'casino_cheer', true, 0.12); this.expr(a, 'laugh'); });
          this.extras.forEach((a, i) => { if (a !== this.dealer && a !== this.croupier && a !== W && i < 4) anim(a, 'celebrate'); });
          this.chips.burst(V(0, TABLE_Y + 0.15, -0.45), 70, 4.6, 2.2);   // behind the lens: they arc over it into the shot
          cine.crash(0.6, 1.1, 0.9);
          this.dof = 0;
          this.sub(CINE_LINES.win, 2.8);
          P.forEach((a, i) => { if (i < 2) setTimeout(() => { if (this.ready) { shoutAt(a, SHOUT.win, i ? 'happy' : 'laugh'); cine.snap(0.85, 0.4); } }, 150 + i * 650); });
        },
        tick: (k) => {
          // the dealer pushes the pot to the players
          const to = V(0, TABLE_Y, 0.35);
          for (const id of ['pot1', 'pot2']) { const g = this.stacks[id]; if (!g.userData.from) g.userData.from = g.position.clone(); g.position.lerpVectors(g.userData.from, to.clone().add(V(id === 'pot1' ? -0.15 : 0.15, 0, 0)), smooth(0.1, 0.6, k)); }
          if (k > 0.1) once('dealerGive', () => anim(this.dealer, 'give', false));
        },
        // worm's-eye from the felt: chips explode past the lens
        cam: (k) => {
          const c = this.center();
          this.camera.position.set(lerp(-0.14, 0.14, k), TABLE_Y + 0.15 + k * 0.05, -0.22);
          this.look.set(c.x, 1.5, c.z);
          this.aim(60);
        },
      },
      {
        name: 'slowmo', at: 21.0, dur: 8.0,
        enter: () => {
          this.slowTarget = 0.22;
          play('slowmo_whoosh', { vol: 0.9 });
          this.music?.setVolume(0.0, 0.8);
          this.loops.push(Sound.play(key('slowmo_dramatic'), { loop: true, bus: 'music', vol: 0.85, offset: 0 }));
          const c = this.center();
          this.parts.confetti(V(c.x, 0, c.z - 0.4), 280, 2.4, 2.8);
          this.chips.burst(V(0, TABLE_Y + 0.2, 0.4), 80, 5.2, 2.6);
          this.holdProp(P[0], makeBottle('champagne'), [0.2, 0, 0]);
          this.holdProp(P[1], makeGlass('beer'));
          this.holdProp(P[2], makeGlass('wine'));
          if (P[3]) this.holdProp(P[3], makeBottle('chang'), [0.1, 0, 0]);
          if (n > 2) anim(P[2], 'dance');
          this.dof = 1;
          cine.handheld = 0.25;
        },
        tick: (k) => {
          if (k > 0.05) once('pop', () => {
            play('champagne_pop', { vol: 1 });
            const a = P[0];
            const p = a.rig.attach('hand_r').getWorldPosition(new THREE.Vector3()).add(V(0, 0.32, 0));
            this.parts.spray(p, V(Math.sin(a.root.rotation.y + Math.PI) * 0.6, 1.4, Math.cos(a.root.rotation.y + Math.PI) * 0.6), 120, 3.2, 0xfff1c8);
            cine.snap(0.82, 0.6);
          });
          if (k > 0.2) once('s4', () => this.sub(CINE_LINES.slowmo, 4.2));
          // turn in toward each other for the toast
          const c = this.center(); c.z -= 0.55;
          P.forEach((a, i) => {
            const sp = this.tableSpot(i, n);
            const want = yawTo(c.x - a.root.position.x, c.z - a.root.position.z);
            let d = want - sp.yaw; d = Math.atan2(Math.sin(d), Math.cos(d));
            a.root.rotation.y = sp.yaw + d * smooth(0.3, 0.5, k);
          });
          if (k > 0.5) once('clink', () => {
            play('cheers_glass_clink', { vol: 1 });
            const c2 = this.center();
            this.parts.spray(V(c2.x, 1.75, c2.z - 0.2), V(0, 1, 0), 60, 1.6, 0xd8a038);
            P.forEach((a, i) => { if (i !== 2 || n <= 2) anim(a, 'celebrate'); });
          });
          if (k > 0.72) once('wow', () => play('wow_crowd', { vol: 0.6 }));
        },
        // slow orbit over the felt, facing the guys (they face the table)
        cam: (k) => {
          const c = this.center();
          const ang = lerp(-0.18 * Math.PI, -0.82 * Math.PI, ease(k));
          const r = 1.75 - k * 0.3;
          this.camera.position.set(c.x + Math.cos(ang) * r, 1.42 + Math.sin(k * 3) * 0.06, c.z - 0.1 + Math.sin(ang) * r);
          this.look.set(c.x, 1.45, c.z - 0.05);
          this.aim(42, Math.sin(k * 5) * 0.025);
        },
      },
      {
        name: 'drink', at: 29.0, dur: 6.0,
        enter: () => {
          this.slowTarget = 1;
          for (const l of this.loops) l.stop(0.6);
          this.loops = [];
          this.music?.setVolume(0.8, 0.5);
          this.chips.clearRain();
          P.forEach((a, i) => {
            const sp = this.tableSpot(i, n); a.root.rotation.y = sp.yaw;
            this.holdProp(a, i % 2 ? makeGlass('beer') : makeBottle(['singha', 'leo', 'chang', 'sangsom'][a.slot! % 4]), i % 2 ? [0, 0, 0] : [0.1, 0, 0]);
            anim(a, 'drink');
          });
          this.dof = 1;
          P.forEach((a) => { face(a, 'drunk'); this.expr(a, 'drunk'); }); // while the camera is on the bottles
          this.sub(CINE_LINES.drink, 3.2);
          play('cheers_glass_clink', { vol: 0.5 });
        },
        tick: (k) => {
          if (k > 0.4) once('drunk', () => P.forEach((a) => anim(a, 'drunk')));
          for (const id of ['h1', 'h2', 'h3']) {
            const at = { h1: 0.45, h2: 0.62, h3: 0.8 }[id]!;
            if (k > at) once(id, () => {
              play('hiccup', { vol: 0.8, pitch: 0.9 + Math.random() * 0.3 });
              const a = P[Math.floor(Math.random() * n)];
              if (a && Math.random() < 0.75) shoutAt(a, SHOUT.drink, rnd(['laugh', 'happy', 'drunk']));
              cine.snap(0.88, 0.35);
            });
          }
        },
        cam: this.cuts([
          [0, this.shot(V(1.2, 0.98, 0.72), V(1.02, 0.95, 0.6), V(0.58, 0.9, 0.15), V(0.56, 0.9, 0.15), 32, 28)],
          // in front of the dealer, over the felt: the whole drunk row, swaying
          [0.32, (q) => {
            this.shot(V(-0.7, 1.5, -0.45), V(0.6, 1.48, -0.5), V(0, 1.4, 1.0), V(0, 1.35, 1.0), 44, 46, Math.sin(q * 5) * 0.08 * q)(q);
          }],
        ]),
      },
      {
        name: 'roulette', at: 35.0, dur: 7.0,
        enter: () => {
          this.slowTarget = 1;
          P.forEach((a, i) => {
            const x = R.x + 0.05 + (i - (n - 1) / 2) * 0.6;
            a.root.position.set(x, 0, R.z + 1.08);
            a.root.rotation.y = 0;
            this.holdProp(a, null);
            anim(a, 'drunk');
          });
          this.wheelW = 7; this.ballW = -11; this.ballR = 0.385; this.ballSettled = false;
          this.sub(CINE_LINES.allin, 2.8);
          this.dof = 0;
          cine.handheld = 0.35;
          shoutAt(P[0], SHOUT.allin, 'determined');
        },
        tick: (k) => {
          const g = this.stacks.rouletteBank;
          if (!g.userData.from) g.userData.from = g.position.clone();
          g.position.lerpVectors(g.userData.from, V(R.x + 0.35, R.y, R.z + 0.05), smooth(0.05, 0.22, k));
          if (k > 0.08) once('push', () => { play('chips_clatter', { vol: 0.9 }); P.forEach((a) => anim(a, 'point', false)); });
          if (k > 0.26) once('spin', () => { play('roulette_spin', { vol: 1 }); this.loops.push(play('heartbeat_slow', { vol: 0.7 })); cine.pushIn(0.2, 3.2); });
          if (k > 0.45) once('s6', () => this.sub(CINE_LINES.spin, 3));
          if (k > 0.5) once('preshock', () => { P.forEach((a) => { face(a, 'shock'); this.expr(a, 'scared'); }); shoutAt(P[n - 1], SHOUT.spin, 'scared'); cine.pushIn(0.22, 1.2); });
          if (k > 0.64) once('wheel2', () => cine.pushIn(0.3, 2.4));
          if (k > 0.78) this.slowTarget = 0.4;
        },
        cam: this.cuts([
          // from the croupier's side: the guys shove everything in
          [0, this.shot(V(R.x + 1.7, 1.6, R.z - 1.45), V(R.x + 1.5, 1.55, R.z - 1.3), V(R.x - 0.1, 1.2, R.z + 1.0), V(R.x - 0.1, 1.2, R.z + 1.0), 46, 42)],
          // the wheel
          [0.26, this.shot(V(wc.x + 0.85, wc.y + 0.6, wc.z + 0.75), V(wc.x + 0.7, wc.y + 0.5, wc.z + 0.62), wc.clone().add(V(0.12, 0, 0.1)), wc.clone().add(V(0.15, 0, 0.12)), 34, 32)],
          // sweaty faces, slow pan along the row
          [0.5, (q) => {
            const xs = P.map((a) => a.root.position.x);
            const x0 = Math.min(...xs), x1 = Math.max(...xs);
            const x = lerp(x0, x1, q);
            this.camera.position.set(x + 0.15, 1.48, R.z + 0.15);
            this.look.set(x, 1.5, R.z + 1.08);
            this.aim(n > 1 ? 46 : 42);
          }],
          // the ball slowing down
          [0.64, this.shot(V(wc.x + 0.55, wc.y + 0.36, wc.z + 0.45), V(wc.x + 0.42, wc.y + 0.3, wc.z + 0.36), wc.clone().add(V(0.15, 0, 0.12)), wc.clone().add(V(0.18, 0, 0.14)), 30, 28)],
        ]),
      },
      {
        name: 'lose', at: 42.0, dur: 6.0,
        enter: () => {
          for (const l of this.loops) l.stop(0.1);
          this.loops = [];
          // freeze frame: record scratch, sepia, the "to be continued" arrow
          play('record_scratch', { vol: 0.9 });
          this.freeze(2.3);
          this.slowTarget = 1;
          this.fx.flash(0.1);
          this.fx.sepiaFreeze(true);
          cine.handheld = 0;
          const m = this.music;
          if (m) { m.setPitch(0.25, 0.9); setTimeout(() => m.stop(0.3), 900); }
          this.amb?.setVolume(0.25, 0.5);
          this.sub(CINE_LINES.tbcIntro, 2.2);
          this.dof = 0;
        },
        tick: (k) => {
          const after = 2.3 / 6.0;
          if (k > after) once('unfreeze', () => {
            this.fx.sepiaFreeze(false);
            cine.handheld = 0.45;
            cine.crash(0.66, 1.2, 0.7);
            play('sad_trombone', { vol: 1 });
            P.forEach((a) => { anim(a, 'casino_despair', true, 0.15); face(a, 'shock'); this.expr(a, 'shocked'); });
            anim(this.croupier, 'wipe');
            this.sub(CINE_LINES.lose, 3.2);
            P.forEach((a, i) => { if (i < 3) setTimeout(() => { if (this.ready) { shoutAt(a, [SHOUT.lose[i % SHOUT.lose.length]], i === 0 ? 'angry' : 'pain'); cine.snap(0.84, 0.4); } }, 120 + i * 500); });
          });
          if (k > after + 0.25) once('sad', () => P.forEach((a) => this.expr(a, 'sad')));
          const kk = clamp01((k - after) / (1 - after));
          const g = this.stacks.rouletteBank;
          const from = V(R.x + 0.35, R.y, R.z + 0.05);
          g.position.lerpVectors(from, V(R.x + 0.4, R.y, R.z - 0.5), smooth(0.25, 0.7, kk));
          g.scale.setScalar(1 - smooth(0.65, 0.85, kk) * 0.999);
          if (kk > 0.3) once('rake', () => { play('chips_clatter', { vol: 0.8, pitch: 0.8 }); play('crowd_aww', { vol: 0.6 }); });
        },
        // across the table from the croupier's side: faces + the wheel in the foreground
        cam: (k) => {
          const c = this.center();
          this.camera.position.set(R.x - 0.75 + k * 0.1, 1.58, R.z - 1.55);
          this.look.set(c.x - 0.2, 1.25, c.z);
          this.aim(40);
        },
      },
      {
        name: 'black', at: 48.0, dur: 6.2,
        enter: () => {
          this.slowTarget = 0.7;
          P.forEach((a) => { anim(a, 'drunk'); face(a, 'drunk'); this.expr(a, 'drunk'); });
          this.dof = 1;
          cine.handheld = 0;
          this.sub(CINE_LINES.black, 4.4);
        },
        tick: (k) => {
          if (k > 0.15) once('hic', () => play('hiccup', { vol: 1, pitch: 0.8 }));
          if (k > 0.55) once('hic2', () => play('hiccup', { vol: 0.7, pitch: 0.7 }));
          const post = this.game.engine.post;
          post.ca.offset.set(this.caBase.x + k * 0.012, this.caBase.y + k * 0.008); // double vision
          post.fade = smooth(0.5, 0.97, k);
          this.amb?.setVolume(0.25 * (1 - k), 0.2);
          if (k > 0.93) once('thud', () => play('body_thud', { vol: 0.9 }));
        },
        // drunk POV of the first guy (his own body is hidden by the lens check)
        cam: (k) => {
          const a = P[0];
          const cam = this.camera;
          const eye = a.root.position.clone().add(V(0, 1.55 - k * 0.5, 0));
          const fw = V(-Math.sin(a.root.rotation.y), 0, -Math.cos(a.root.rotation.y));
          cam.position.copy(eye).addScaledVector(fw, 0.12);
          const ang = a.root.rotation.y + k * 2.4 + Math.sin(k * 7) * 0.15;
          this.look.set(eye.x - Math.sin(ang) * 2, eye.y + Math.sin(k * 5) * 0.2 - k * 0.4, eye.z - Math.cos(ang) * 2);
          this.aim(44 + k * 20, Math.sin(k * 4) * 0.25 + k * 0.6);
          this.focus.copy(this.look).lerp(eye, 0.9);
        },
      },
    ];
    // the waitress strolls between the bar and the tables the whole time (around the tables, not through them)
    const wpath = [V(10, 0, 3), V(4.2, 0, 3.4), V(2.7, 0, -1.5), V(8.6, 0, -1.25)];
    let wi = 0;
    let wyaw = W.root.rotation.y;
    this.walkWaitress = (dt: number) => {
      const to = wpath[(wi + 1) % wpath.length];
      const p = W.root.position;
      const d = to.clone().sub(p); d.y = 0;
      const L = d.length();
      if (L < 0.1) { wi = (wi + 1) % wpath.length; return; }
      const sp = 1.0;
      p.addScaledVector(d.normalize(), Math.min(L, sp * dt));
      // turn smoothly at the corners instead of snapping
      const want = yawTo(d.x, d.z);
      let dy = want - wyaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      wyaw += dy * Math.min(1, dt * 4);
      W.root.rotation.y = wyaw;
      W.rig.setMove(sp);
    };
  }

  // ------------------------------------------------------------------ poker (playable hand)

  /** the regulars and the boss stand at the card table all night; the humans join them for the hand */
  private castPoker() {
    if (this.pokerState === 'off') return;
    const n = this.players.length;
    const meId = this.game.me?.id;
    const heroIdx = Math.max(0, this.players.findIndex((a) => a.pid === meId));
    const plan = planSeats(n, heroIdx);
    this.pokerHero = plan.human[heroIdx];
    const seats: (PokerPlayer | null)[] = [null, null, null, null, null];
    this.players.forEach((a, i) => {
      seats[plan.human[i]] = { rig: a.rig, root: a.root, name: i === heroIdx ? { th: 'คุณ', en: 'You' } : { th: `เพื่อน ${i + 1}`, en: `Friend ${i + 1}` },
        persona: { tight: 0.5, aggro: 0.4, bluff: 0.08 }, stack: HERO_STACK, human: true, hero: i === heroIdx, slot: a.slot };
    });
    const chars = this.game.chars;
    let r = 0;
    for (const s of plan.npc) {
      const def = s === plan.boss ? BOSS : REGULARS[r++ % REGULARS.length];
      const sp = pokerSeat(s);
      const a = this.addActor({ ...chars.randomLook(def.arch, def.seed), ...def.over }, sp.pos, sp.yaw, 'idle', true, true);
      a.slot = 5 + s;
      this.pokerNpcs.push(a);
      seats[s] = { rig: a.rig, root: a.root, name: def.name, persona: def.persona, stack: def.stack, boss: s === plan.boss, slot: a.slot };
    }
    this.pokerSeats = seats;
  }

  private startPoker() {
    this.pokerState = 'on';
    this.t = POKER_AT;
    this.fx?.duotone(false); this.fx?.focusLines(false); this.fx?.sepiaFreeze?.(false);
    this.menace.clear();
    this.cine.restoreAll(); this.cine.clear(); this.cine.dutch(0); this.cine.handheld = 0.1;
    this.dof = 0; this.slowTarget = 1;
    this.music?.setVolume(0.45, 0.8);
    // crisp, properly exposed cards and chips while you play: no DOF / lens fringing, a fraction of the bloom,
    // thinner room haze, a mostly neutral grade and a softer table spot (all just uniforms / intensities: free)
    const post = this.game.engine.post;
    const fog = this.scene.fog as THREE.FogExp2 | null;
    this.pokerPost = { bloom: post.bloom.intensity, fog: fog?.density ?? 0, key: this.set.key.intensity };
    post.setDOF(false);
    post.bloom.intensity = this.pokerPost.bloom * 0.3;
    post.ca.offset.set(0, 0);
    post.setLook({}, 0.75);
    if (fog) fog.density = this.pokerPost.fog * 0.3;
    this.set.key.intensity = this.pokerPost.key * 0.6;
    // the old blackjack props go
    for (const [k, g] of Object.entries(this.stacks)) if (k !== 'rouletteBank') g.visible = false;
    for (const c of this.cards) c.visible = false;
    if (this.tableDrinks) this.tableDrinks.visible = false;   // they stood right where the boss keeps his cards
    // everyone takes their seat (a camera cut: nobody sees the move)
    this.pokerSeats.forEach((p, s) => {
      if (!p?.human) return;
      const sp = pokerSeat(s);
      const a = this.players.find((x) => x.root === p.root);
      if (a) { a.root.position.copy(sp.pos); a.root.rotation.y = sp.yaw; a.speed = 0; a.rig.setMove(0); a.rig.play('idle', { loop: true, fade: 0.2 }); this.holdProp(a, null); }
    });
    const seatOf = (p: PokerPlayer) => ({ rig: p.rig, root: p.root, props: [], speed: 0, slot: p.slot } as unknown as Actor);
    this.poker = new PokerGame({
      game: this.game, scene: this.scene, camera: this.camera, seats: this.pokerSeats, heroSeat: this.pokerHero, dealer: this.dealer,
      say: (p, line) => {
        const hd = this.bubble(seatOf(p), line);
        this.pokerTalk = this.pokerTalk.filter((x) => x.alive);
        if (hd) this.pokerTalk.push(hd);
        while (this.pokerTalk.length > 2) this.pokerTalk.shift()!.close();
      },
      sub: (line, sec) => this.sub(line, sec ?? 3),
      slow: (v) => { this.slowTarget = v; },
      snap: () => this.cine.snap(0.86, 0.4),
      crash: () => this.cine.crash(0.7, 1.0, 0.5),
      onDone: () => this.endPoker(),
    });
  }

  /** hand over: the regulars leave, the night goes on at the bar (the 'drink' beat), broke, then roulette */
  private endPoker() {
    if (this.pokerState !== 'on') return;
    this.poker?.dispose(); this.poker = null;
    this.pokerState = 'done';
    for (const hd of this.pokerTalk) hd.close();
    this.pokerTalk = [];
    if (this.pokerPost) {
      const post = this.game.engine.post;
      post.bloom.intensity = this.pokerPost.bloom;
      post.ca.offset.copy(this.caBase);
      post.setLook('casino', 1);
      const fog = this.scene.fog as THREE.FogExp2 | null;
      if (fog) fog.density = this.pokerPost.fog;
      this.set.key.intensity = this.pokerPost.key;
      this.pokerPost = null;
    }
    this.dropPokerNpcs();
    if (this.tableDrinks) this.tableDrinks.visible = true;
    const n = this.players.length;
    this.players.forEach((a, i) => { const sp = this.tableSpot(i, n); a.root.position.copy(sp.p); a.root.rotation.y = sp.yaw; });
    const di = this.beats.findIndex((b) => b.name === 'drink');
    if (di > 0) { this.t = Math.max(this.t, this.beats[di].at); this.bi = Math.max(this.bi, di - 1); }
    this.cine.clear();
    this.music?.setVolume(0.8, 0.5);
  }

  private pokerOff() { this.pokerState = 'off'; this.dropPokerNpcs(); }

  private dropPokerNpcs() {
    for (const a of this.pokerNpcs) {
      const k = this.extras.indexOf(a);
      if (k >= 0) this.extras.splice(k, 1);
      try { a.rig.dispose(); } catch { /* */ }
      a.root.removeFromParent();
    }
    this.pokerNpcs = [];
  }

  // ------------------------------------------------------------------ frame

  private frame(raw: number) {
    if (!this.ready) return;
    const game = this.game;
    raw = Math.min(raw, 0.1);
    // host publishes the clock; others catch up when behind
    if (game.isHost) {
      this.pubT += raw;
      if (this.pubT > 0.5) { this.pubT = 0; game.g.casinoT = Math.round(this.t * 10) / 10; }
    } else if ((game.g.casinoT ?? 0) > this.t + 1.5) this.t = game.g.casinoT;
    if (this.pokerState === 'on' && this.t > POKER_AT + 1.5) this.endPoker();   // the host's clock jumped past us
    if (!this.done && this.pokerState !== 'on') this.t += raw;
    if (this.pokerState === 'wait' && !this.done && this.t >= POKER_AT) { if (this.t < POKER_AT + 1.2) this.startPoker(); else this.pokerOff(); }

    // slow motion (eased); freeze frames override it
    if (this.t < this.freezeUntil) this.slow = 0.012;
    else this.slow += (this.slowTarget - this.slow) * (1 - Math.exp(-raw * 5));
    game.engine.timeScale = this.slow;
    Sound.timeScale = 0.6 + Math.max(0.2, this.slow) * 0.4;
    const dt = raw * this.slow;

    // beats (enter every beat we pass, even when jumping)
    let target = this.beats.length - 1;
    for (let i = 0; i < this.beats.length; i++) if (this.t < this.beats[i].at + this.beats[i].dur) { target = i; break; }
    while (this.bi < target) {
      this.bi++;
      this.cine.clear();
      try { this.beats[this.bi].enter?.(); } catch (e) { console.error('[intro] beat', e); }
    }
    const b = this.beats[this.bi];
    const k = clamp01((this.t - b.at) / b.dur);
    if (this.poker) {
      try { this.poker.update(raw, dt); this.look.copy(this.poker.lookPoint); } catch (e) { console.error('[intro] poker', e); }
    } else {
      try { b.tick?.(k, dt, raw); } catch (e) { console.error('[intro] tick', e); }
      try { b.cam(k, this.t); } catch (e) { console.error('[intro] cam', e); }
    }
    // camera post: crash/snap zooms, push-ins, handheld, dutch; then hide whoever blocks the lens
    this.cine.apply(this.camera, raw);
    this.camera.updateMatrixWorld();
    // (first person at the poker table: never hide yourself — your arms are in shot)
    const heroRoot = this.poker ? this.pokerSeats[this.pokerHero]?.root : null;
    this.cine.cheat(this.camera, this.look, [...this.players, ...this.extras].filter((a) => a.root !== heroRoot), new Set(b.name === 'black' ? [] : this.players.map((a) => a.root)));

    // depth of field follows the shot's focus
    const post = game.engine.post;
    if (this.dof > 0.5) {
      post.setDOF(true, Math.max(0.2, this.camera.position.distanceTo(this.focus)), b.name === 'black' ? 5 + k * 6 : 3.2);
    } else post.setDOF(false);

    // world
    this.set.update(this.t, dt);
    this.updateWheel(dt);
    this.chips.update(dt);
    this.parts.update(dt);
    this.walkWaitress?.(dt);
    for (const a of [...this.players, ...this.extras]) a.rig.update(dt);
    this.menace.update(raw, this.camera);
    this.fx.update(raw);
    this.gags?.update(this.t);
    try { this.gagTick(b.name, k, raw); } catch (e) { console.warn('[intro] gags', e); }

    // skip (hold Space / E)
    const holding = Input.isDown('Space') || Input.isDown('KeyE');
    this.skipHold = holding ? this.skipHold + raw : Math.max(0, this.skipHold - raw * 2);
    this.renderSkip();
    if (this.skipHold > 1.0 && !this.done) { this.skipHold = 0; this.requestSkip(); }

    if (this.t >= CASINO_LEN && !this.done) this.finish();
  }

  private updateWheel(dt: number) {
    const s = this.set;
    this.wheelW *= Math.exp(-dt * 0.18);
    s.wheel.rotation.y += this.wheelW * dt;
    if (!this.ballSettled) {
      this.ballW *= Math.exp(-dt * 0.42);
      this.ballA += this.ballW * dt;
      if (Math.abs(this.ballW) < 3.2) this.ballR = Math.max(0.31, this.ballR - dt * 0.12);
      if (Math.abs(this.ballW) < 1.6 && this.wheelW > 0) { this.ballSettled = true; this.ballA -= s.wheel.rotation.y; }
    }
    const a = this.ballSettled ? this.ballA + s.wheel.rotation.y : this.ballA;
    const bounce = !this.ballSettled && this.ballR < 0.36 ? Math.abs(Math.sin(this.ballA * 3)) * 0.012 : 0;
    s.ball.position.set(s.wheelCenter.x - ROULETTE.x + Math.cos(a) * this.ballR, s.wheelCenter.y - 0.06 + 0.03 + bounce, Math.sin(a) * this.ballR);
    s.ball.position.add(V(0, 0, 0));
    // ball lives in the roulette group (local to the table)
    s.ball.position.x = ROULETTE.wheelX + Math.cos(a) * this.ballR;
    s.ball.position.y = ROULETTE.y + 0.085 + bounce;
    s.ball.position.z = Math.sin(a) * this.ballR;
  }

  /** background homage gags, timed by beat (all local, purely visual) */
  private gagTick(beat: string, k: number, raw: number) {
    const c = this.coat, d = this.drama;
    const say = (a: Actor | null | undefined, th: string, en: string, expr?: string) => {
      if (!a) return;
      this.bubble(a, { th, en });
      if (expr) this.expr(a, expr, 1.6);
      try { a.rig.setTalking?.(true); } catch {}
      setTimeout(() => { try { a.rig.setTalking?.(false); } catch {} }, 1200);
    };
    const play1 = (a: Actor | null | undefined, name: string, loop = true, speed = 1) => a?.rig.play(name as any, { loop, fade: 0.2, speed });
    if (beat !== this.gagBeat) {
      this.gagBeat = beat; this.gagT = 0;
      if (c) {
        if (beat === 'pose') {
          play1(c, 'cine_menace');
          this.menace.emit(() => this.head(c).clone().add(V(0, 0.15, 0)), 'go', 1.4, -1);
        } else if (beat === 'win') {
          // rapid "punch flurry" at nobody, Thai sound-effect parody
          play1(c, 'slap', true, 3.2);
          say(c, 'โอะระๆๆๆๆๆๆ!!', 'O-RAH-RAH-RAH-RAH!!', 'angry');
          this.menace.emit(() => this.head(c).clone().add(V(0, 0.1, 0)), 'do', 3, -1);
        } else if (beat === 'slowmo') {
          play1(c, 'cine_cross');
        } else if (beat === 'lose') {
          play1(c, 'facepalm', false);
          say(c, '…ยาเระๆ ซวยละพวกนี้', '…good grief. These guys are done', 'sad');
        } else if (beat === 'bet' || beat === 'drink') play1(c, 'cine_menace');
      }
    }
    this.gagT += raw;
    // the coat guy sighs every so often
    if (c && beat !== 'win' && beat !== 'lose' && beat !== 'black') {
      this.sighT -= raw;
      if (this.sighT <= 0) { this.sighT = 9 + Math.random() * 6; say(c, 'เฮ้อ… ยาเระๆ', '*sigh* … good grief'); }
    }
    if (c && beat === 'win' && this.gagT > 2.2 && this.gagT - raw <= 2.2) { play1(c, 'cine_point'); this.menace.stop(); }
    // slap-drama loop (from the drinks to the roulette): slap → reel → sob, every ~4.5 s
    if (d && (beat === 'drink' || beat === 'roulette' || beat === 'slowmo')) {
      const [w, h] = d;
      this.dramaT += raw;
      const lines: [string, string, string, string][] = [
        ['แกเอาเงินค่าเทอมลูกมาเล่นบาคาร่าเหรอ!!', 'You gambled our kid\'s school fees?!', 'ฮืออออ ชั้นผิดไปแล้ววว', 'Waaah, I was wrong!'],
        ['คืนเงินผ่อนรถชั้นมาเดี๋ยวนี้!!', 'Give me back the car payment NOW!', 'แม่จ๋าาาา', 'Mommyyyy'],
        ['ตบให้สุด! หยุดที่รัก!!', 'Slap till I love you!!', 'เจ็บแต่จบ… ไม่จบสักที', 'It hurts and it never ends'],
      ];
      const L = lines[this.dramaPhase % lines.length];
      const t = this.dramaT;
      if (t > 0.1 && t - raw <= 0.1) { play1(w, 'slap', false); say(w, L[0], L[1], 'angry'); }
      if (t > 0.45 && t - raw <= 0.45) { play1(h, 'get_slapped', false); play(['slap_hard'], { vol: 0.55 }); this.expr(h, 'pain', 1.2); }
      if (t > 1.5 && t - raw <= 1.5) { play1(h, 'sad'); say(h, L[2], L[3], 'sad'); play1(w, 'angry'); }
      if (t > 4.6) { this.dramaT = 0; this.dramaPhase++; }
    }
  }

  private bubble(a: Actor, text: { th: string; en?: string }) {
    const head = () => (a.rig.headWorld ? a.rig.headWorld(new THREE.Vector3()) : a.root.position.clone().add(V(0, 1.85, 0)));
    return this.game.ui.shout(head, text, { duration: 1.6, scale: 0.8, speaker: a.rig, vrate: 0.9 + ((a.slot ?? 0) % 4) * 0.06, vfx: 'hall' } as any);
  }

  // ------------------------------------------------------------------ skip & end

  private makeSkipHint() {
    const d = (this.skipEl = document.createElement('div'));
    d.style.cssText = `position:absolute;right:3.2vw;bottom:calc(9vh + 14px);display:flex;align-items:center;gap:10px;color:#f5ecd9;font:400 clamp(12px,1.05vw,15px) ${F.body};text-shadow:0 1px 3px #000;opacity:0;transition:opacity .5s;pointer-events:none`;
    d.innerHTML = `<svg width="26" height="26" viewBox="0 0 26 26"><circle cx="13" cy="13" r="10" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="2.4"/><circle class="ring" cx="13" cy="13" r="10" fill="none" stroke="#f2d27a" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="62.8" stroke-dashoffset="62.8" transform="rotate(-90 13 13)"/></svg><span>${CASINO.skip} <kbd style="display:inline-block;padding:0 .4em;border:1px solid rgba(255,255,255,.55);border-bottom-width:2px;border-radius:4px;font:600 .9em ${F.ui};background:rgba(0,0,0,.35)">Space</kbd> ${CASINO.skipTail}<small class="votes" style="opacity:.75;margin-left:6px"></small></span>`;
    (Overlay.root ?? document.body).appendChild(d);
    setTimeout(() => { if (this.skipEl) this.skipEl.style.opacity = '0.8'; }, 1200);
    setTimeout(() => { if (this.skipEl && this.skipHold <= 0) this.skipEl.style.opacity = '0.35'; }, 7000);
  }

  private renderSkip() {
    const d = this.skipEl;
    if (!d) return;
    const ring = d.querySelector('.ring') as SVGCircleElement | null;
    if (ring) ring.setAttribute('stroke-dashoffset', String(62.8 * (1 - clamp01(this.skipHold / 1.0))));
    if (this.skipHold > 0) d.style.opacity = '1';
    const votes = (this.game.g.skipVotes ?? []) as number[];
    const v = d.querySelector('.votes') as HTMLElement | null;
    const np = this.game.players().length;
    if (v) v.textContent = votes.length && np > 1 ? `(${votes.length}/${np})` : '';
  }

  private requestSkip() {
    const game = this.game;
    if (game.isHost) this.finish();
    else game.intent('intro.skipCasino', {});
    play('whoosh_text', { vol: 0.5 });
  }

  /** HOST: end the cutscene for everyone. */
  finish() {
    const game = this.game;
    if (this.done) return;
    this.done = true;
    if (!game.isHost) return;
    game.engine.post.fade = 1;
    game.g.introStep = params.get('intro') ? undefined : 'wake';
    game.g.introT0 = game.g.time;
    game.setScene('world', 'intro');
  }
}

/** HOST intent: a client asked to skip. Everyone must agree (the host's own skip ends it at once). */
export function installCasinoIntents(game: Game, current: () => CasinoScene | null) {
  game.onIntent('intro.skipCasino', (pl) => {
    if (game.g.scene !== 'casino') return;
    const v: number[] = [...(game.g.skipVotes ?? [])];
    if (!v.includes(pl.id)) v.push(pl.id);
    game.g.skipVotes = v;
    const others = game.players().filter((p) => p.peer !== game.session.selfId);
    if (others.every((p) => v.includes(p.id))) current()?.finish();
  });
  if (params.has('casinolab')) console.info('[intro] casino lab');
}
