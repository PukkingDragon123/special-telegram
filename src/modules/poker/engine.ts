/* ============================================================================================
 * Texas Hold'em rules engine (pure, no three.js): cards, 7-card hand evaluation, one hand's
 * betting state machine (blinds, preflop/flop/turn/river, min-raise, all-ins, side pots) and a
 * small opponent AI (Monte-Carlo equity vs. pot odds + a personality: tight/loose, bluff rate).
 *
 * Cards are 0..51: rank = c % 13 (0 = deuce … 12 = ace), suit = (c / 13) | 0 (0 ♣, 1 ♦, 2 ♥, 3 ♠) —
 * the same layout as the deck atlas (public/assets/gen/intro/deck52.jpg: column = rank, row = suit).
 * ========================================================================================== */

export type Card = number;
export const rankOf = (c: Card) => c % 13;
export const suitOf = (c: Card) => (c / 13) | 0;
export const card = (rank: number, suit: number): Card => suit * 13 + rank;
const RANK_CH = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const SUIT_CH = ['♣', '♦', '♥', '♠'];
export const cardName = (c: Card) => RANK_CH[rankOf(c)] + SUIT_CH[suitOf(c)];

// ------------------------------------------------------------------ evaluation

export const CAT = { HIGH: 0, PAIR: 1, TWO_PAIR: 2, TRIPS: 3, STRAIGHT: 4, FLUSH: 5, FULL_HOUSE: 6, QUADS: 7, STRAIGHT_FLUSH: 8 } as const;
export const CAT_NAME: { th: string; en: string }[] = [
  { th: 'ไพ่สูง', en: 'High card' }, { th: 'หนึ่งคู่', en: 'One pair' }, { th: 'สองคู่', en: 'Two pair' },
  { th: 'ตอง', en: 'Three of a kind' }, { th: 'สเตรท', en: 'Straight' }, { th: 'ฟลัช', en: 'Flush' },
  { th: 'ฟูลเฮาส์', en: 'Full house' }, { th: 'โฟร์การ์ด', en: 'Four of a kind' }, { th: 'สเตรทฟลัช', en: 'Straight flush' },
];

const pack = (cat: number, ks: number[]) => {
  let s = cat;
  for (let i = 0; i < 5; i++) s = s * 13 + (ks[i] ?? 0);
  return s;
};
export const catOf = (score: number) => Math.floor(score / 13 ** 5);

/** highest straight top rank in a rank bitmask (wheel A-5 = 3), or -1 */
function straightTop(mask: number) {
  for (let top = 12; top >= 4; top--) {
    let ok = true;
    for (let k = 0; k < 5; k++) if (!(mask & (1 << (top - k)))) { ok = false; break; }
    if (ok) return top;
  }
  if ((mask & 0b1000000001111) === 0b1000000001111) return 3;
  return -1;
}

/** Best 5-of-n score (n = 5..7); higher wins, equal ties. */
export function evaluate(cards: Card[]): number {
  const cnt = new Array(13).fill(0);
  const suitCnt = [0, 0, 0, 0];
  const suitMask = [0, 0, 0, 0];
  let mask = 0;
  for (const c of cards) { const r = rankOf(c), s = suitOf(c); cnt[r]++; suitCnt[s]++; suitMask[s] |= 1 << r; mask |= 1 << r; }
  let flushSuit = -1;
  for (let s = 0; s < 4; s++) if (suitCnt[s] >= 5) flushSuit = s;
  if (flushSuit >= 0) {
    const sf = straightTop(suitMask[flushSuit]);
    if (sf >= 0) return pack(CAT.STRAIGHT_FLUSH, [sf]);
  }
  const quads: number[] = [], trips: number[] = [], pairs: number[] = [], singles: number[] = [];
  for (let r = 12; r >= 0; r--) {
    if (cnt[r] === 4) quads.push(r); else if (cnt[r] === 3) trips.push(r); else if (cnt[r] === 2) pairs.push(r); else if (cnt[r] === 1) singles.push(r);
  }
  if (quads.length) {
    const kick = Math.max(...[...trips, ...pairs, ...singles, ...quads.slice(1)]);
    return pack(CAT.QUADS, [quads[0], kick]);
  }
  if (trips.length && (trips.length > 1 || pairs.length)) {
    const t = trips[0];
    const p = Math.max(trips[1] ?? -1, pairs[0] ?? -1);
    return pack(CAT.FULL_HOUSE, [t, p]);
  }
  if (flushSuit >= 0) {
    const ks: number[] = [];
    for (let r = 12; r >= 0 && ks.length < 5; r--) if (suitMask[flushSuit] & (1 << r)) ks.push(r);
    return pack(CAT.FLUSH, ks);
  }
  const st = straightTop(mask);
  if (st >= 0) return pack(CAT.STRAIGHT, [st]);
  if (trips.length) return pack(CAT.TRIPS, [trips[0], ...[...pairs, ...singles].sort((a, b) => b - a).slice(0, 2)]);
  if (pairs.length >= 2) {
    const rest = [...pairs.slice(2), ...singles].sort((a, b) => b - a);
    return pack(CAT.TWO_PAIR, [pairs[0], pairs[1], rest[0] ?? 0]);
  }
  if (pairs.length) return pack(CAT.PAIR, [pairs[0], ...singles.slice(0, 3)]);
  return pack(CAT.HIGH, singles.slice(0, 5));
}

/** Plain-language hand name, e.g. { th: 'ฟูลเฮาส์ A', en: 'Full house, aces full' } */
export function handName(score: number): { th: string; en: string } {
  const cat = catOf(score);
  const top = Math.floor(score / 13 ** 4) % 13;
  const n = CAT_NAME[cat];
  if (cat === CAT.HIGH) return { th: `${n.th} ${RANK_CH[top]}`, en: `${RANK_CH[top]} high` };
  if (cat === CAT.FULL_HOUSE) return { th: `${n.th} ${RANK_CH[top]}`, en: `${n.en}, ${RANK_CH[top]}s full` };
  if (cat === CAT.STRAIGHT || cat === CAT.STRAIGHT_FLUSH) return { th: `${n.th} ถึง ${RANK_CH[top]}`, en: `${n.en} to ${RANK_CH[top]}` };
  if (cat === CAT.FLUSH) return { th: n.th, en: n.en };
  return { th: `${n.th} ${RANK_CH[top]}`, en: `${n.en}, ${RANK_CH[top]}s` };
}

// ------------------------------------------------------------------ randomness

export type Rng = () => number;
export function makeRng(seed: number): Rng {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0) / 4294967296);
}

/** Monte-Carlo equity of `hole` against `opp` random hands on `board` (share of pots won, ties split). */
export function equity(hole: Card[], board: Card[], opp: number, iters: number, rng: Rng): number {
  const used = new Set<number>([...hole, ...board]);
  const rest: number[] = [];
  for (let c = 0; c < 52; c++) if (!used.has(c)) rest.push(c);
  const need = 5 - board.length;
  let won = 0;
  const b = board.slice();
  for (let it = 0; it < iters; it++) {
    // partial Fisher-Yates: enough cards for the board + every opponent
    const take = need + opp * 2;
    for (let i = 0; i < take; i++) { const j = i + Math.floor(rng() * (rest.length - i)); const t = rest[i]; rest[i] = rest[j]; rest[j] = t; }
    b.length = board.length;
    for (let i = 0; i < need; i++) b.push(rest[i]);
    const mine = evaluate([...hole, ...b]);
    let best = 0, ties = 0, lose = false;
    for (let o = 0; o < opp; o++) {
      const s = evaluate([rest[need + o * 2], rest[need + o * 2 + 1], ...b]);
      if (s > mine) { lose = true; break; }
      if (s === mine) ties++;
      best = Math.max(best, s);
    }
    if (!lose) won += 1 / (ties + 1);
  }
  return won / Math.max(1, iters);
}

// ------------------------------------------------------------------ one hand

export type Street = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown' | 'done';
export type ActKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | 'sb' | 'bb';

export interface Seat {
  id: number;
  stack: number;
  hole: Card[];
  /** chips put in during the current street */
  bet: number;
  /** chips put in during the whole hand */
  total: number;
  folded: boolean;
  allIn: boolean;
  /** acted since the last full raise (this street) */
  acted: boolean;
  lastAct: ActKind | null;
  out: boolean;
}

export interface Action { kind: 'fold' | 'check' | 'call' | 'raise' | 'allin'; to?: number }

export interface HandResult {
  winners: { seat: number; amount: number; score: number }[];
  scores: Map<number, number>;
}

export class Hand {
  seats: Seat[];
  board: Card[] = [];
  street: Street = 'preflop';
  /** index into seats of who acts now (-1 = nobody / betting closed) */
  toAct = -1;
  curBet = 0;
  minRaise: number;
  button: number;
  result: HandResult | null = null;
  private deck: Card[];

  constructor(stacks: number[], button: number, public sb: number, public bb: number, deck: Card[], holes: Card[][]) {
    this.deck = deck.slice();
    this.button = button;
    this.minRaise = bb;
    this.seats = stacks.map((s, i) => ({ id: i, stack: s, hole: holes[i] ?? [], bet: 0, total: 0, folded: false, allIn: false, acted: false, lastAct: null, out: s <= 0 }));
    // blinds: heads-up the button posts the small blind
    const live = this.liveOrder(button);
    const sbI = live.length === 2 ? button : this.nextLive(button);
    const bbI = this.nextLive(sbI);
    this.put(sbI, Math.min(sb, this.seats[sbI].stack)); this.seats[sbI].lastAct = 'sb';
    this.put(bbI, Math.min(bb, this.seats[bbI].stack)); this.seats[bbI].lastAct = 'bb';
    this.curBet = Math.max(this.seats[sbI].bet, this.seats[bbI].bet);
    this.toAct = this.nextToAct(bbI);
  }

  get pot() { return this.seats.reduce((a, s) => a + s.total, 0); }
  get inHand() { return this.seats.filter((s) => !s.out && !s.folded); }
  toCall(i: number) { return Math.max(0, this.curBet - this.seats[i].bet); }
  /** smallest legal "raise to" amount for seat i */
  minRaiseTo(i: number) { return Math.min(this.seats[i].stack + this.seats[i].bet, this.curBet + this.minRaise); }
  maxRaiseTo(i: number) { return this.seats[i].stack + this.seats[i].bet; }

  private liveOrder(from: number) { const o: number[] = []; for (let k = 1; k <= this.seats.length; k++) { const i = (from + k) % this.seats.length; if (!this.seats[i].out) o.push(i); } return o; }
  private nextLive(from: number) { for (let k = 1; k <= this.seats.length; k++) { const i = (from + k) % this.seats.length; if (!this.seats[i].out) return i; } return from; }
  private nextToAct(from: number) {
    for (let k = 1; k <= this.seats.length; k++) {
      const i = (from + k) % this.seats.length, s = this.seats[i];
      if (!s.out && !s.folded && !s.allIn) return i;
    }
    return -1;
  }
  private put(i: number, amt: number) {
    const s = this.seats[i];
    amt = Math.max(0, Math.min(amt, s.stack));
    s.stack -= amt; s.bet += amt; s.total += amt;
    if (s.stack <= 0) s.allIn = true;
  }

  /** Apply the current actor's action. Returns false when it was illegal (nothing changes). */
  act(a: Action): boolean {
    const i = this.toAct;
    if (i < 0) return false;
    const s = this.seats[i];
    const call = this.toCall(i);
    switch (a.kind) {
      case 'fold': s.folded = true; s.lastAct = 'fold'; break;
      case 'check': if (call > 0) return false; s.lastAct = 'check'; break;
      case 'call': this.put(i, call); s.lastAct = s.allIn ? 'allin' : call > 0 ? 'call' : 'check'; break;
      case 'allin': case 'raise': {
        const to = a.kind === 'allin' ? s.stack + s.bet : Math.min(Math.max(a.to ?? 0, this.minRaiseTo(i)), s.stack + s.bet);
        if (to <= this.curBet) { this.put(i, call); s.lastAct = s.allIn ? 'allin' : call > 0 ? 'call' : 'check'; break; }
        const raiseBy = to - this.curBet;
        this.put(i, to - s.bet);
        // a short all-in does not reopen the betting
        if (raiseBy >= this.minRaise) { this.minRaise = raiseBy; for (const o of this.seats) if (o !== s) o.acted = false; }
        this.curBet = to;
        s.lastAct = s.allIn ? 'allin' : this.curBet > this.bb && this.street === 'preflop' ? 'raise' : this.seats.some((o) => o !== s && o.bet > 0) ? 'raise' : 'bet';
        break;
      }
    }
    s.acted = true;
    this.advance(i);
    return true;
  }

  private bettingClosed() {
    const live = this.inHand;
    if (live.length <= 1) return true;
    const canAct = live.filter((s) => !s.allIn);
    if (canAct.length === 0) return true;
    if (canAct.length === 1 && canAct[0].bet >= this.curBet) return true;
    return canAct.every((s) => s.acted && s.bet === this.curBet);
  }

  private advance(from: number) {
    if (this.inHand.length <= 1) { this.finish(); return; }
    if (!this.bettingClosed()) { this.toAct = this.nextToAct(from); return; }
    this.toAct = -1;   // the controller deals the next street (with its animation) via nextStreet()
  }

  /** true when the street's betting is over and the next card(s) can be dealt */
  get streetOver() { return this.toAct < 0 && this.street !== 'showdown' && this.street !== 'done'; }
  /** true when no more betting can happen this hand (everyone left is all-in) */
  get runOut() { return this.inHand.filter((s) => !s.allIn).length <= 1; }

  nextStreet() {
    for (const s of this.seats) { s.bet = 0; s.acted = false; if (!s.folded && !s.allIn && s.lastAct !== 'fold') s.lastAct = null; }
    this.curBet = 0; this.minRaise = this.bb;
    if (this.inHand.length <= 1) { this.finish(); return; }
    if (this.street === 'preflop') { this.board.push(this.draw(), this.draw(), this.draw()); this.street = 'flop'; }
    else if (this.street === 'flop') { this.board.push(this.draw()); this.street = 'turn'; }
    else if (this.street === 'turn') { this.board.push(this.draw()); this.street = 'river'; }
    else { this.street = 'showdown'; this.finish(); return; }
    this.toAct = this.runOut ? -1 : this.nextToAct(this.button);
  }

  private draw() { return this.deck.shift()!; }

  /** settle the pot(s): side pots by contribution level */
  private finish() {
    if (this.result) return;
    const scores = new Map<number, number>();
    const live = this.inHand;
    if (live.length === 1) {
      const w = live[0];
      const amt = this.pot;
      w.stack += amt;
      this.result = { winners: [{ seat: w.id, amount: amt, score: 0 }], scores };
      for (const s of this.seats) s.total = 0;
      this.street = 'done';
      return;
    }
    for (const s of live) scores.set(s.id, evaluate([...s.hole, ...this.board]));
    const levels = [...new Set(this.seats.filter((s) => s.total > 0).map((s) => s.total))].sort((a, b) => a - b);
    const won = new Map<number, number>();
    let prev = 0;
    for (const lv of levels) {
      let pot = 0;
      for (const s of this.seats) pot += Math.max(0, Math.min(s.total, lv) - prev);
      const elig = live.filter((s) => s.total >= lv);
      if (!elig.length || pot <= 0) { prev = lv; continue; }
      const best = Math.max(...elig.map((s) => scores.get(s.id)!));
      const ws = elig.filter((s) => scores.get(s.id) === best);
      const share = Math.floor(pot / ws.length);
      ws.forEach((s, k) => won.set(s.id, (won.get(s.id) ?? 0) + share + (k === 0 ? pot - share * ws.length : 0)));
      prev = lv;
    }
    for (const [id, amt] of won) this.seats[id].stack += amt;
    for (const s of this.seats) s.total = 0;
    this.result = { winners: [...won].map(([seat, amount]) => ({ seat, amount, score: scores.get(seat) ?? 0 })), scores };
    this.street = 'done';
  }
}

// ------------------------------------------------------------------ opponent AI

export interface Persona { tight: number; aggro: number; bluff: number }

/** A sensible decision for seat i: equity vs. pot odds, sized by personality, with the occasional bluff. */
export function decide(h: Hand, i: number, p: Persona, rng: Rng): Action {
  const s = h.seats[i];
  const opp = Math.max(1, h.inHand.length - 1);
  const eq = equity(s.hole, h.board, Math.min(opp, 3), h.street === 'preflop' ? 90 : 140, rng);
  const call = h.toCall(i);
  const pot = h.pot;
  const odds = call / Math.max(1, pot + call);
  // fair share of the pot at this table size; above it = value, below = drawing / weak
  const fair = 1 / (opp + 1);
  const strength = eq / fair;   // 1 = average
  const r = rng();
  const raiseTo = (frac: number) => Math.round((h.curBet + Math.max(h.minRaise, (pot + call) * frac)) / h.bb) * h.bb;
  if (call === 0) {
    if (strength > 1.55 - p.aggro * 0.3 && r < 0.75) return { kind: 'raise', to: raiseTo(0.5 + p.aggro * 0.4) };
    if (r < p.bluff * (h.street === 'river' ? 0.6 : 1)) return { kind: 'raise', to: raiseTo(0.55) };
    return { kind: 'check' };
  }
  // facing a bet
  const need = odds + p.tight * 0.08;
  if (eq < need) {
    if (r < p.bluff * 0.35 && call < s.stack * 0.25) return { kind: 'raise', to: raiseTo(0.7) };
    return { kind: 'fold' };
  }
  if (strength > 2 - p.aggro * 0.4 && r < 0.45 + p.aggro * 0.3) {
    const to = raiseTo(0.6 + p.aggro * 0.5);
    return to >= h.maxRaiseTo(i) * 0.85 ? { kind: 'allin' } : { kind: 'raise', to };
  }
  return { kind: 'call' };
}
