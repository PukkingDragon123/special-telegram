import * as THREE from 'three';
import type { Game } from '../../game/game';
import { Input } from '../../core/input';
import { T } from '../../core/lang';
import { tl, type TL } from '../../core/util';
import { play } from '../intro/util';
import { TABLE_Y } from '../intro/casino-set';
import { Hand, decide, makeRng, card, rankOf, suitOf, evaluate, handName, type Persona, type Card, type Action, type Rng } from './engine';
import { CardMesh, ChipField, ChipSlide, seat, boardSpot, DEAL_FROM, POT_AT, SEATS, BOARD_Z, disposeCardShared, type Pile } from './table';
import { PokerHud, type HudAct } from './hud';
import { NARR, TALK, UI } from './lines';

/* ============================================================================================
 * The casino night's poker hand, played by YOU in first person (src/modules/intro/casino.ts runs
 * it where the old card cutscene was). One full hand of Texas Hold'em — blinds, preflop, flop,
 * turn, river, showdown — against the boss and the regulars (sensible equity-based AI with tells
 * and trash talk). The deck is stacked: pocket aces, a set on the flop, aces full on the turn…
 * and the boss's one-outer on the river. Fold and the boss mocks you and deals again; fold twice
 * and his boys take your money anyway. Your own arms do the work (two-bone IK on the rig):
 * left hand peeks at the hole cards, right hand pushes the chips / knocks to check.
 * ========================================================================================== */

export { seat, SEATS } from './table';

export interface PokerPlayer { rig: any; root: THREE.Object3D; name: TL; persona: Persona; stack: number; boss?: boolean; hero?: boolean; human?: boolean; slot?: number }

export interface PokerHost {
  game: Game;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** index = seat 0..4 (null = empty) */
  seats: (PokerPlayer | null)[];
  heroSeat: number;
  dealer: { rig: any } | null;
  say(p: PokerPlayer, line: TL): void;
  sub(line: TL, sec?: number): void;
  slow(v: number): void;
  snap(): void;
  crash(): void;
  onDone(): void;
}

/** Seat plan: you in the middle, friends beside you, NPC regulars on the rest; the boss on an end seat. */
export function planSeats(humans: number, heroIdx: number) {
  const ORDER = [2, 1, 3, 0, 4];
  const human: number[] = [];
  human[heroIdx] = 2;
  let k = 1;
  for (let i = 0; i < humans; i++) if (i !== heroIdx) human[i] = ORDER[k++];
  const npc = ORDER.slice(k);
  const boss = npc.includes(4) ? 4 : npc.includes(0) ? 0 : npc[0];
  return { human, npc, boss };
}

/** the regulars: looks (archetype, seed, overrides), names, play styles */
export const REGULARS: { arch: string; seed: number; over: any; name: TL; persona: Persona; stack: number }[] = [
  { arch: 'auntie_vendor', seed: 302, over: { top: { id: 'shirt_satin', color: '#2f6b4a' }, acc: ['gold_chain'] }, name: tl('ป้าแจ๋ว', 'Auntie Jaew'), persona: { tight: 0.3, aggro: 0.7, bluff: 0.12 }, stack: 7200 },
  { arch: 'karaoke_uncle', seed: 304, over: {}, name: tl('ลุงเปี๊ยก', 'Uncle Piak'), persona: { tight: 0.8, aggro: 0.25, bluff: 0.03 }, stack: 5400 },
  { arch: 'tourist_backpacker', seed: 303, over: { acc: [] }, name: tl('ฝรั่งเมา', 'Drunk tourist'), persona: { tight: 0.1, aggro: 0.5, bluff: 0.25 }, stack: 8800 },
];
export const BOSS = { arch: 'gangster_lite', seed: 301, over: { acc: ['gold_chain', 'sunglasses'], top: { id: 'shirt_satin', color: '#1b1b1f' } }, name: tl('เสี่ยตี๋', 'Sia Tee'), persona: { tight: 0.4, aggro: 0.8, bluff: 0.1 } as Persona, stack: 60000 };
export const HERO_STACK = 10000;
const SB = 100, BB = 200;

type Wait = number | (() => boolean);

interface SeatView { stack: Pile; bet: Pile; cards: CardMesh[]; act: string; reveal: string }

const C = (s: string) => card('23456789TJQKA'.indexOf(s[0]), 'cdhs'.indexOf(s[1]));
const pick = <T,>(a: T[], r: Rng) => a[Math.floor(r() * a.length)];
const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _e = new THREE.Euler();

export class PokerGame {
  private hud: PokerHud;
  private field = new ChipField();
  private group = new THREE.Group();
  private views: SeatView[] = [];
  private pot: Pile;
  private slides: ChipSlide[] = [];
  private board: CardMesh[] = [];
  private hand: Hand | null = null;
  private stacks: number[];
  private handNo = 0;
  private mocks = 0;
  private heroFolded = false;
  private choice: Action | null = null;
  /** the flow is waiting for your decision (buttons live only then) */
  private awaiting = false;
  private co: Generator<Wait, void, void> | null = null;
  private wait: Wait = 0;
  private rng: Rng = makeRng(Date.now() & 0xffff);
  private outcome: 'again' | 'end' = 'end';
  // first-person presentation
  private peek = 0;
  private autoPeek = 0;
  private knock = 0;
  private heroSlide: ChipSlide | null = null;
  private look = new THREE.Vector3();
  private lookInit = false;
  private focus: THREE.Vector3 | null = null;
  private focusT = 0;
  private fov = 52;
  private fovTarget = 52;
  private reachL = new THREE.Vector3();
  private reachR = new THREE.Vector3();
  private reachInit = false;
  private done = false;
  private bossRaisedPre = false;
  /** the hero's eye point, measured once before the arms start reaching (reaching leans the spine) */
  private eye: THREE.Vector3 | null = null;

  constructor(private host: PokerHost) {
    const h = host;
    h.scene.add(this.group, this.field.group);
    this.hud = new PokerHud(SEATS);
    this.hud.onAct = (a, to) => this.heroAct(a, to);
    this.stacks = h.seats.map((p) => (p ? p.stack : 0));
    for (let i = 0; i < SEATS; i++) {
      const s = seat(i);
      this.views.push({ stack: this.field.pile(s.stack, this.stacks[i]), bet: this.field.pile(s.bet, 0), cards: [], act: '', reveal: '' });
    }
    this.pot = this.field.pile(POT_AT, 0);
    const hero = h.seats[h.heroSeat];
    try { hero?.rig.update?.(0); this.eye = hero?.rig.eyeWorld ? hero.rig.eyeWorld(new THREE.Vector3()) : null; } catch { /* */ }
    if (hero && (!this.eye || this.eye.y < 1.2)) this.eye = hero.root.position.clone().setY(1.6);
    try { hero?.rig.setFirstPerson?.(true); } catch { /* procedural rig */ }
    this.co = this.main();
    this.wait = 0.2;
  }

  /** where the first-person camera is looking (the scene's lens-blocker check uses it) */
  get lookPoint() { return this.look; }
  get bossSeat() { return this.host.seats.findIndex((p) => p?.boss); }
  get heroSeat() { return this.host.heroSeat; }

  // ------------------------------------------------------------------ flow

  private *main(): Generator<Wait, void, void> {
    this.host.sub(NARR.start, 3.4);
    play('card_shuffle', { vol: 0.6 });
    yield 1.2;
    for (;;) {
      this.handNo++;
      yield* this.playHand();
      if (this.outcome === 'again') continue;
      break;
    }
    yield 1.2;
    this.finish();
  }

  /** the stacked deck: hand 2 is the same story with the suits shuffled around */
  private rigDeck() {
    const perm = this.handNo === 1 ? [0, 1, 2, 3] : [2, 3, 0, 1];
    const P = (c: Card) => card(rankOf(c), perm[suitOf(c)]);
    const heroHole = ['As', 'Ah'].map(C).map(P);
    const bossHole = ['Kh', '7h'].map(C).map(P);
    const boardCards = ['Ad', 'Ks', '7c', 'Kd', 'Kc'].map(C).map(P);
    // nobody else may hold the last ace (a chop) — every king is already spoken for
    const banned = new Set([...heroHole, ...bossHole, ...boardCards, P(C('Ac'))]);
    const pool: Card[] = [];
    for (let c = 0; c < 52; c++) if (!banned.has(c)) pool.push(c);
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    const holes: Card[][] = [];
    for (let i = 0; i < SEATS; i++) holes[i] = i === this.heroSeat ? heroHole : i === this.bossSeat ? bossHole : [pool.pop()!, pool.pop()!];
    return { holes, board: boardCards };
  }

  private *playHand(): Generator<Wait, void, void> {
    const host = this.host;
    this.heroFolded = false;
    this.bossRaisedPre = false;
    for (const v of this.views) { v.act = ''; v.reveal = ''; }
    const live = this.stacks.map((s, i) => (host.seats[i] && s > 0 ? s : 0));
    const { holes, board } = this.rigDeck();
    // the boss has the button: the blinds land on the next two seats
    const h = (this.hand = new Hand(live, this.bossSeat, SB, BB, board, holes));
    this.refreshHud();
    // blinds
    for (const s of h.seats) if (s.bet > 0) this.moveChips(s.id, s.bet, live[s.id]);
    this.views.forEach((v, i) => { v.act = h.seats[i].lastAct ? T(UI.acts[h.seats[i].lastAct!]) : ''; });
    yield 0.5;
    // deal two rounds, one card at a time, starting left of the button
    try { host.dealer?.rig.play('give', { loop: false, fade: 0.2 }); } catch { /* */ }
    for (let r = 0; r < 2; r++) {
      for (let k = 1; k <= SEATS; k++) {
        const i = (this.bossSeat + k) % SEATS;
        if (h.seats[i].out) continue;
        this.dealHole(i, r);
        play('card_shuffle', { vol: 0.32, pitch: 1.7 + this.rng() * 0.2 });
        yield 0.11;
      }
    }
    yield 0.5;
    this.autoPeek = this.handNo === 1 ? 2.6 : 1.6;
    if (this.handNo === 1) { yield 0.8; host.sub(NARR.aces, 2.8); play('heartbeat_slow', { vol: 0.35 }); }
    yield 1.6;

    while (h.street !== 'done') {
      if (h.streetOver) {
        yield* this.collectBets();
        h.nextStreet();
        this.refreshHud();
        if ((h.street as string) === 'done') break;
        yield* this.dealBoard();
        continue;
      }
      const i = h.toAct;
      const s = h.seats[i];
      const before = { bet: s.bet, stack: s.stack };
      this.refreshHud();
      if (i === this.heroSeat) {
        this.choice = null;
        this.awaiting = true;
        this.refreshHud();
        yield () => this.choice !== null;
        this.awaiting = false;
        if (!h.act(this.choice!)) h.act(h.toCall(i) > 0 ? { kind: 'call' } : { kind: 'check' });
      } else {
        // (once you've folded, the others finish the hand briskly)
        yield ((i === this.bossSeat ? 1.1 : 0.6) + this.rng() * 0.8) * (this.heroFolded ? 0.35 : 1);
        const a = i === this.bossSeat ? this.bossMove(h, i) : decide(h, i, host.seats[i]!.persona, this.rng);
        if (!h.act(a)) h.act(h.toCall(i) > 0 ? { kind: 'call' } : { kind: 'check' });
      }
      this.afterAct(i, before);
      this.refreshHud();
      yield 0.45;
    }
    yield* this.collectBets();
    yield* this.resolve();
  }

  /** the boss plays the stacked hand to build the biggest possible pot */
  private bossMove(h: Hand, i: number): Action {
    const call = h.toCall(i), pot = h.pot;
    const hero = h.seats[this.heroSeat];
    const heroIn = !hero.folded && !hero.out;
    const to = (x: number) => Math.max(h.minRaiseTo(i), Math.round(x / 100) * 100);
    switch (h.street) {
      case 'preflop':
        // open-raise (or raise the limpers) once, then just call whatever comes
        if (!this.bossRaisedPre && h.curBet <= BB) { this.bossRaisedPre = true; return { kind: 'raise', to: to(BB * 3.5) }; }
        return call === 0 ? { kind: 'check' } : { kind: 'call' };
      case 'flop':
        if (call === 0) return { kind: 'raise', to: to(pot * 0.55) };
        if (call < pot * 0.4 && this.rng() < 0.45) return { kind: 'raise', to: to(h.curBet * 2.6) };
        return { kind: 'call' };
      case 'turn':
        // a big bet that still leaves you something behind for the river
        if (call === 0) return heroIn && hero.stack > 0 ? { kind: 'raise', to: to(Math.min(pot * 0.75, hero.stack * 0.5)) } : { kind: 'check' };
        return { kind: 'call' };
      default:
        if (call === 0) return heroIn && !hero.acted && !hero.allIn ? { kind: 'check' } : { kind: 'allin' };
        return heroIn && !hero.allIn ? { kind: 'allin' } : { kind: 'call' };
    }
  }

  private heroAct(a: HudAct, to: number) {
    const h = this.hand;
    if (!h || h.toAct !== this.heroSeat || this.choice || !this.awaiting) return;
    if (a === 'raise' && to >= h.maxRaiseTo(this.heroSeat)) a = 'allin';
    this.choice = a === 'raise' ? { kind: 'raise', to } : { kind: a };
    this.hud.enabled = false;
  }

  // ------------------------------------------------------------------ visuals of actions

  private dealHole(i: number, r: number) {
    const h = this.hand!;
    const c = new CardMesh(h.seats[i].hole[r]);
    const s = seat(i);
    c.cur.copy(DEAL_FROM);
    c.goal.copy(s.cards).addScaledVector(s.right, r ? 0.045 : -0.045).setY(TABLE_Y + 0.0012 + r * 0.0008);
    c.yaw = s.yaw + (r ? -0.06 : 0.06);
    c.faceUp = false;
    c.flipSpeed = 4;
    if (i === this.heroSeat) c.heroK = r;
    c.step(0);
    this.group.add(c);
    this.views[i].cards.push(c);
  }

  /** chips from a seat's stack to its bet (the hero's right hand pushes them) */
  private moveChips(i: number, amount: number, stackBefore: number) {
    if (amount <= 0) return;
    const v = this.views[i], s = seat(i);
    v.stack.amount = Math.max(0, stackBefore - amount);
    const tmp = this.field.pile(s.stack, amount);
    const sl = new ChipSlide(tmp, s.stack.clone(), s.bet.clone(), i === this.heroSeat ? 0.55 : 0.4, () => {
      tmp.amount = 0; tmp.visible = false;
      v.bet.amount += amount;
      this.field.dirty = true;
    });
    this.slides.push(sl);
    if (i === this.heroSeat) this.heroSlide = sl;
    play('chips_clatter', { vol: 0.35 + Math.min(0.4, amount / 20000), pitch: 0.95 + this.rng() * 0.15 });
  }

  private afterAct(i: number, before: { bet: number; stack: number }) {
    const h = this.hand!, s = h.seats[i], host = this.host, p = host.seats[i]!;
    const v = this.views[i];
    const put = s.bet - before.bet;
    if (put > 0) this.moveChips(i, put, before.stack);
    const kind = s.lastAct ?? 'check';
    v.act = T(UI.acts[kind]) + (put > 0 && kind !== 'call' ? ` ${s.bet.toLocaleString('en-US')}` : put > 0 ? ` ${put.toLocaleString('en-US')}` : '');
    const r = this.rng();
    if (kind === 'fold') {
      // muck: slide the two cards to the dealer face down
      for (const c of v.cards) { c.heroK = -1; c.faceUp = false; c.goal.set(0.18 + this.rng() * 0.08, TABLE_Y + 0.002, -0.38); c.yaw = this.rng() * 3; }
      setTimeout(() => { for (const c of v.cards) c.visible = false; }, 900);
      play('card_shuffle', { vol: 0.3, pitch: 1.3 });
      if (i === this.heroSeat) { this.heroFolded = true; this.peek = 0; this.autoPeek = 0; }
      else { this.expr(p, r < 0.5 ? 'sad' : 'angry'); if (r < 0.4) host.say(p, pick(TALK.npcFold, this.rng)); }
    } else if (kind === 'check') {
      if (i === this.heroSeat) this.knock = 0.5;
      else if (r < 0.2 && !p.boss) host.say(p, pick(TALK.npcCheck, this.rng));
      else if (p.boss && h.street === 'river') host.say(p, pick(TALK.bossCheck, this.rng));
    } else if (i !== this.heroSeat) {
      if (p.boss) {
        if (kind === 'allin') { host.say(p, pick(TALK.bossShove, this.rng)); this.setFocus(_v.set(0, 0.98, -0.3).lerp(this.headOf(i), 0.35), 1.6); host.snap(); this.expr(p, 'smug'); play('bass_boom', { vol: 0.5 }); }
        else if (kind === 'raise' || kind === 'bet') { if (r < 0.45) host.say(p, this.fresh(TALK.bossRaise)); this.expr(p, 'smug'); }
        else if (r < 0.4) host.say(p, pick(TALK.bossCall, this.rng));
      } else if (kind === 'raise' || kind === 'bet' || kind === 'allin') { if (r < 0.6) host.say(p, pick(TALK.npcRaise, this.rng)); this.expr(p, 'determined'); }
      else if (r < 0.3) host.say(p, pick(TALK.npcCall, this.rng));
    }
  }

  private *collectBets(): Generator<Wait, void, void> {
    let any = false;
    for (let i = 0; i < SEATS; i++) {
      const v = this.views[i];
      if (v.bet.amount <= 0) continue;
      any = true;
      const amt = v.bet.amount;
      v.bet.amount = 0;
      const tmp = this.field.pile(v.bet.pos, amt);
      this.slides.push(new ChipSlide(tmp, v.bet.pos.clone(), POT_AT.clone(), 0.45, () => { tmp.amount = 0; tmp.visible = false; this.pot.amount += amt; this.field.dirty = true; }));
    }
    if (any) { play('chips_clatter', { vol: 0.55 }); yield 0.65; }
    for (const v of this.views) if (v.act && !v.act.startsWith(T(UI.acts.fold))) v.act = '';
    this.refreshHud();
  }

  private *dealBoard(): Generator<Wait, void, void> {
    const h = this.hand!, host = this.host;
    const fresh = h.board.slice(this.board.length);
    const isRiver = h.street === 'river';
    const heroIn = !this.heroFolded;
    const big = isRiver && heroIn && h.seats[this.bossSeat] && !h.seats[this.bossSeat].folded;
    try { host.dealer?.rig.play('give', { loop: false, fade: 0.2 }); } catch { /* */ }
    for (const c0 of fresh) {
      const c = new CardMesh(c0);
      c.cur.copy(DEAL_FROM);
      c.goal.copy(boardSpot(this.board.length)).setY(TABLE_Y + 0.001);
      c.yaw = 0; c.faceUp = false; c.step(0);
      this.group.add(c); this.board.push(c);
      play('card_shuffle', { vol: 0.3, pitch: 1.6 });
      yield 0.16;
    }
    this.setFocus(new THREE.Vector3(0, TABLE_Y, BOARD_Z), big ? 6 : 1.8);
    if (big) {
      // the river: slow motion, heartbeat, the camera leans in on one card
      host.sub(NARR.river, 2.4);
      host.slow(0.3);
      this.fovTarget = 38;
      play('slowmo_whoosh', { vol: 0.7 });
      play('heartbeat_slow', { vol: 0.8 });
      yield 2.0;
      const c = this.board[this.board.length - 1];
      c.flipSpeed = 1.1;
      c.faceUp = true;
      play('card_shuffle', { vol: 0.5, pitch: 0.7 });
      yield 3.2;
      play('bass_boom', { vol: 0.9 });
      host.crash();
      for (const p of host.seats) if (p && !p.hero) this.expr(p, p.boss ? 'laugh' : 'shocked');
      yield 1.2;
      host.slow(1);
      this.fovTarget = 52;
    } else {
      yield 0.25;
      for (const c of this.board) if (!c.faceUp) { c.faceUp = true; play('card_shuffle', { vol: 0.25, pitch: 1.9 }); yield 0.22; }
      yield 0.4;
      if (h.street === 'turn' && heroIn && this.handNo === 1 && this.rng() < 0.8) host.sub(pick(TALK.heroBig, this.rng), 2.4);
    }
    if (h.runOut) yield 0.9;
  }

  private *resolve(): Generator<Wait, void, void> {
    const h = this.hand!, host = this.host, r = h.result!;
    const showdown = r.scores.size > 1;
    if (showdown) {
      host.slow(0.45);
      // turn everyone's cards up; the boss last
      const order = [...r.scores.keys()].sort((a, b) => (a === this.bossSeat ? 1 : b === this.bossSeat ? -1 : 0));
      for (const i of order) {
        const v = this.views[i];
        for (const c of v.cards) { c.heroK = -1; c.faceUp = true; c.flipSpeed = 2.4; }
        v.reveal = T(handName(r.scores.get(i)!));
        v.act = '';
        play('card_shuffle', { vol: 0.4, pitch: 1.2 });
        this.refreshHud();
        if (i === this.bossSeat) this.setFocus(this.views[i].cards[0].goal.clone().lerp(_v.set(0, TABLE_Y, BOARD_Z), 0.3), 2.5);
        yield i === this.bossSeat ? 1.6 : 0.8;
      }
      const heroLost = r.scores.has(this.heroSeat) && !r.winners.some((w) => w.seat === this.heroSeat);
      if (heroLost) {
        play('crowd_aww', { vol: 0.8 }); play('lose_sting', { vol: 0.6 });
        host.crash();
        const boss = host.seats[this.bossSeat];
        if (boss) { host.say(boss, pick(TALK.bossWin, this.rng)); boss.rig.play?.('casino_cheer', { loop: false, fade: 0.15 }); this.expr(boss, 'laugh'); }
        const hero = host.seats[this.heroSeat]!;
        this.expr(hero, 'shocked');
        yield 1.0;
        host.sub(NARR.beat, 3.6);
        yield 1.4;
      }
      host.slow(1);
    }
    // the pot goes to the winner(s)
    const amt = this.pot.amount;
    this.pot.amount = 0;
    for (const w of r.winners) {
      const share = r.winners.length > 1 ? Math.round(amt / r.winners.length) : amt;
      const tmp = this.field.pile(POT_AT, share);
      const v = this.views[w.seat];
      this.slides.push(new ChipSlide(tmp, POT_AT.clone(), seat(w.seat).stack.clone(), 0.8, () => { tmp.amount = 0; tmp.visible = false; this.field.dirty = true; }));
    }
    play('chips_clatter', { vol: 0.8, pitch: 0.9 });
    yield 0.9;
    this.stacks = h.seats.map((s) => s.stack);
    this.views.forEach((v, i) => { v.stack.amount = this.stacks[i]; });
    this.field.dirty = true;
    yield 1.0;
    this.outcome = 'end';
    if (this.heroFolded) {
      this.mocks++;
      const boss = host.seats[this.bossSeat]!;
      if (this.mocks === 1) {
        host.say(boss, pick(TALK.bossMockFold, this.rng));
        this.expr(boss, 'laugh');
        yield 1.4;
        host.sub(NARR.foldAgain, 2.8);
        yield 1.6;
        this.outcome = 'again';
      } else {
        // the boys take it anyway
        host.say(boss, pick(TALK.bossTake, this.rng));
        host.snap();
        const hv = this.views[this.heroSeat];
        const take = this.stacks[this.heroSeat];
        hv.stack.amount = 0;
        const tmp = this.field.pile(seat(this.heroSeat).stack, take);
        this.slides.push(new ChipSlide(tmp, seat(this.heroSeat).stack.clone(), seat(this.bossSeat).stack.clone(), 1.1, () => { tmp.amount = 0; tmp.visible = false; this.views[this.bossSeat].stack.amount += take; this.field.dirty = true; }));
        this.stacks[this.bossSeat] += take; this.stacks[this.heroSeat] = 0;
        play('chips_clatter', { vol: 0.9 });
        yield 1.3;
        host.sub(NARR.taken, 3.2);
        yield 2.4;
      }
    }
    // clear the table
    for (const v of this.views) for (const c of v.cards) { c.faceUp = false; c.heroK = -1; c.goal.copy(DEAL_FROM); }
    for (const c of this.board) { c.faceUp = false; c.goal.copy(DEAL_FROM); }
    yield 0.7;
    for (const v of this.views) { for (const c of v.cards) c.removeFromParent(); v.cards = []; v.reveal = ''; v.act = ''; }
    for (const c of this.board) c.removeFromParent();
    this.board = [];
  }

  private finish() {
    if (this.done) return;
    this.done = true;
    this.host.onDone();
  }

  // ------------------------------------------------------------------ helpers

  /** a line not said in the last few lines */
  private said: string[] = [];
  private fresh(lines: TL[]) {
    const ok = lines.filter((l) => !this.said.includes(l.th));
    const l = pick(ok.length ? ok : lines, this.rng);
    this.said = [l.th, ...this.said].slice(0, 3);
    return l;
  }
  private expr(p: PokerPlayer, e: string) { try { p.rig.setExpression?.(e, { hold: 1.6 }); } catch { /* */ } }
  private headOf(i: number) {
    const p = this.host.seats[i];
    if (!p) return seat(i).pos.clone().setY(1.6);
    return p.rig.headWorld ? p.rig.headWorld(new THREE.Vector3()).add(_w.set(0, -0.1, 0)) : p.root.position.clone().setY(1.6);
  }
  private setFocus(p: THREE.Vector3, sec: number) { this.focus = p.clone(); this.focusT = sec; }

  private refreshHud() {
    const h = this.hand;
    if (!h) return;
    const i = this.heroSeat, s = h.seats[i];
    const mine = s.folded ? '' : T(handName(evaluate([...s.hole, ...h.board])));
    const turn = h.toAct === i && this.awaiting && !this.choice;
    const toCall = h.toCall(i);
    this.hud.set({
      pot: h.pot, toCall, stack: s.stack, hand: mine, street: T(UI.streets[h.street] ?? UI.streets.showdown), yourTurn: turn,
      canRaise: s.stack > toCall, raiseMin: Math.min(h.minRaiseTo(i), h.maxRaiseTo(i)), raiseMax: h.maxRaiseTo(i), step: 100, curBet: h.curBet,
      others: this.host.seats.map((p, k) => (p && k !== i ? { name: T(p.name), stack: Math.max(0, this.views[k].stack.amount), act: this.views[k].reveal || this.views[k].act, folded: h.seats[k].folded, active: h.toAct === k } : null))
        .filter(Boolean) as any,
    });
  }

  // ------------------------------------------------------------------ per frame

  /** raw = real seconds, dt = slow-motion scaled seconds */
  update(raw: number, dt: number) {
    if (this.done) return;
    const host = this.host;
    // input
    if (this.hud.enabled) {
      if (Input.wasPressed('KeyF')) this.hud.fire('fold');
      if (Input.wasPressed('KeyC')) this.hud.fire('check');
      if (Input.wasPressed('KeyR')) this.hud.fire('raise');
      if (Input.wasPressed('KeyA')) this.hud.fire('allin');
      if (Input.wasPressed('ArrowUp') || Input.wasPressed('ArrowRight')) this.hud.nudge(1);
      if (Input.wasPressed('ArrowDown') || Input.wasPressed('ArrowLeft')) this.hud.nudge(-1);
    }
    // the flow
    if (this.co) {
      if (typeof this.wait === 'function') { if (this.wait()) this.wait = 0; }
      else this.wait -= raw;
      let guard = 0;
      while (this.co && typeof this.wait === 'number' && this.wait <= 0 && guard++ < 20) {
        const r = this.co.next();
        if (r.done) { this.co = null; break; }
        this.wait = r.value as Wait;
      }
    }
    // props
    this.slides = this.slides.filter((s) => s.update(dt, this.field));
    if (this.heroSlide && !this.slides.includes(this.heroSlide)) this.heroSlide = null;
    this.field.sync();
    this.poseHero(raw, dt);
    for (const v of this.views) for (const c of v.cards) if (c.heroK < 0) c.step(dt);
    for (const c of this.board) c.step(dt);
    this.camera(raw);
    this.tags();
    // the others watch whoever is acting (or the board)
    const h = this.hand;
    const tgt = h && h.toAct >= 0 ? this.headOf(h.toAct) : _v.set(0, TABLE_Y + 0.1, BOARD_Z);
    host.seats.forEach((p, i) => { if (p && i !== this.heroSeat) { try { p.rig.lookAt?.(h && h.toAct === i ? _w.set(0, TABLE_Y, BOARD_Z) : tgt); } catch { /* */ } } });
  }

  /** the hero's hole cards (felt ↔ peek in front of the eyes) and both arms */
  private poseHero(raw: number, dt: number) {
    const hero = this.host.seats[this.heroSeat];
    if (!hero) return;
    const S = seat(this.heroSeat);
    const eye = this.eye ?? hero.root.position.clone().setY(1.6);
    this.autoPeek = Math.max(0, this.autoPeek - raw);
    const want = !this.heroFolded && (Input.isDown('KeyQ') || this.autoPeek > 0) && this.views[this.heroSeat].cards.some((c) => c.heroK >= 0) ? 1 : 0;
    this.peek += (want - this.peek) * (1 - Math.exp(-raw * 7));
    const headQ = _q.setFromEuler(_e.set(-0.55, S.yaw, 0, 'YXZ'));
    const mid = _w.set(0, 0, 0);
    let n = 0;
    for (const c of this.views[this.heroSeat].cards) {
      if (c.heroK < 0) continue;
      c.step(dt);   // felt pose (goal, flip)
      if (this.peek > 0.001) {
        const k = c.heroK;
        const pp = _v.set(k ? 0.034 : -0.034, -0.06, -0.4).applyQuaternion(headQ).add(eye);
        const pq = _q2.copy(headQ).multiply(new THREE.Quaternion().setFromEuler(_e.set(Math.PI / 2 - 0.25, 0, k ? -0.12 : 0.12)));
        const e = this.peek * this.peek * (3 - 2 * this.peek);
        c.position.lerp(pp, e);
        c.quaternion.slerp(pq, e);
      }
      mid.add(c.position); n++;
    }
    if (n) mid.multiplyScalar(1 / n);
    // arms: left peeks / rests by the cards, right pushes chips / knocks / rests by the stack
    // peeking: the left hand pinches the cards' bottom edge (wrist just below and behind them)
    const L = n && this.peek > 0.03 ? mid.clone().add(_v.set(0, -0.065, 0.03).applyQuaternion(headQ)) : n ? S.cards.clone().addScaledVector(S.dir, 0.06).addScaledVector(S.right, -0.1).setY(TABLE_Y + 0.03) : S.at(1.3, -0.16, TABLE_Y + 0.05);
    let R: THREE.Vector3;
    let rShape = 'relax';
    if (this.heroSlide) { R = this.heroSlide.pile.pos.clone().addScaledVector(S.dir, 0.035).setY(TABLE_Y + 0.03); rShape = 'flat'; }
    else if (this.knock > 0) {
      this.knock = Math.max(0, this.knock - raw);
      R = S.at(1.02, 0.1, TABLE_Y + 0.02 + Math.abs(Math.sin(this.knock * Math.PI * 4)) * 0.05); rShape = 'fist';
      if (this.knock > 0.24 && this.knock - raw <= 0.24) play('coin_on_table', { vol: 0.25, pitch: 0.6 });
    } else R = S.stack.clone().addScaledVector(S.dir, 0.09).setY(TABLE_Y + 0.035);
    if (!this.reachInit) { this.reachL.copy(L); this.reachR.copy(R); this.reachInit = true; }
    const kk = 1 - Math.exp(-raw * (this.heroSlide ? 18 : 9));
    this.reachL.lerp(L, kk); this.reachR.lerp(R, kk);
    try {
      hero.rig.reach?.(1, this.reachL, { w: n && this.peek > 0.03 ? Math.min(1, 0.75 + this.peek * 0.25) : 0.8, shape: n && this.peek > 0.03 ? 'pinch' : 'relax' });
      hero.rig.reach?.(-1, this.reachR, { w: 0.85, shape: rShape });
    } catch { /* procedural rig: no IK */ }
  }

  private camera(raw: number) {
    const host = this.host, cam = host.camera;
    const S = seat(this.heroSeat);
    const eye = this.eye ?? S.pos.clone().setY(1.6);
    cam.position.copy(eye);
    // where to look: peeked cards > a moment's focus > between your cards and the board
    let tgt: THREE.Vector3;
    if (this.focus && this.focusT > 0) { this.focusT -= raw; tgt = this.focus; if (this.focusT <= 0) this.focus = null; }
    else {
      // across the felt toward the dealer (the board sits in the lower third); glance a little at whoever is acting
      tgt = _v.set(0, 0.98, -0.3);
      const h = this.hand;
      if (h && h.toAct >= 0 && h.toAct !== this.heroSeat) tgt = tgt.clone().lerp(this.headOf(h.toAct), 0.25);
    }
    if (this.peek > 0.05) {
      const cs = this.views[this.heroSeat].cards.filter((c) => c.heroK >= 0);
      if (cs.length) { const m = cs[0].position.clone().add(cs[cs.length - 1].position).multiplyScalar(0.5); tgt = tgt.clone().lerp(m, Math.min(1, this.peek * 1.3)); }
    }
    if (!this.lookInit) { this.look.copy(tgt); this.lookInit = true; }
    this.look.lerp(tgt, 1 - Math.exp(-raw * 4.5));
    cam.up.set(0, 1, 0);
    cam.lookAt(this.look);
    this.fov += (this.fovTarget - this.fov) * (1 - Math.exp(-raw * 2.5));
    cam.fov = this.fov;
    cam.updateProjectionMatrix();
  }

  private tags() {
    const h = this.hand, host = this.host;
    for (let i = 0; i < SEATS; i++) {
      const p = host.seats[i];
      if (!p || i === this.heroSeat || !h) { this.hud.tag(i, null, host.camera, tl(''), 0, '', false, false); continue; }
      const s = h.seats[i];
      const head = this.headOf(i).add(_w.set(0, 0.42, 0));
      const v = this.views[i];
      this.hud.tag(i, head, host.camera, p.name, Math.max(0, v.stack.amount), v.reveal || v.act, s.folded, h.toAct === i);
    }
  }

  dispose() {
    this.done = true;
    this.co = null;
    this.hud.dispose();
    this.field.dispose();
    this.group.removeFromParent();
    disposeCardShared();
    const hero = this.host.seats[this.heroSeat];
    try { hero?.rig.reach?.(1, null); hero?.rig.reach?.(-1, null); hero?.rig.setFirstPerson?.(false); } catch { /* */ }
    for (const p of this.host.seats) { try { p?.rig.lookAt?.(null); } catch { /* */ } }
    this.host.slow(1);
  }
}
