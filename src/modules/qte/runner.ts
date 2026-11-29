import type { Game } from '../../game/game';
import { Input } from '../../core/input';
import { Sound } from '../../core/audio';
import { F } from '../../core/fonts';
import { L } from '../../core/lang';

/* ============================================================================================
 * Quick-time events (local, per peer). A plain key prompt: a white key cap with the letter, a thin
 * ring that runs down (the time left) or fills (hold), a flat meter for mashing. No glow, no gradients.
 *
 *   qte.run({ kind: 'mash', key: 'Space', label: {th:'ดัน!', en:'PUSH!'}, sec: 4, need: 9 }) → Promise<boolean>
 *
 * kinds:  tap   — press the key before the ring runs out (timing: true → press while the closing ring
 *                 is on the key cap; too early = miss)
 *         mash  — press `need` times before the time is up (the meter drains a little)
 *         hold  — keep the key down for `need` seconds (letting go drains it)
 * While a prompt is up the game runs in slow motion (engine.timeScale = slow) and the sound slows with it.
 * Timing is in REAL seconds, so the host's timeouts and the prompt agree whatever the slow-mo is.
 * ========================================================================================== */

export type QteKind = 'tap' | 'mash' | 'hold';
type TLike = string | { th: string; en?: string | null };

export interface QteSpec {
  kind: QteKind;
  /** KeyboardEvent.code: 'Space', 'KeyE', 'ShiftLeft' (either Shift counts), … */
  key: string;
  label: TLike;
  /** time limit, real seconds */
  sec: number;
  /** mash: presses · hold: seconds */
  need?: number;
  /** tap: hit the closing ring on the key cap instead of "any time" */
  timing?: boolean;
  /** game time scale while the prompt is up (default 0.35 tap · 0.6 mash/hold) */
  slow?: number;
  /** called on every accepted press (mash) / every frame of holding (hold) with progress 0..1 */
  onPress?: (k: number) => void;
  /** every frame with progress 0..1 (for camera / hand motion) */
  onTick?: (k: number, held: boolean) => void;
  /** success sound key (default a punchy hit) */
  hit?: string;
}

interface Run { s: QteSpec; t: number; prog: number; done: boolean; resolve: (ok: boolean) => void; pressT: number }

const KEYNAME: Record<string, string> = { Space: 'SPACE', ShiftLeft: 'SHIFT', ShiftRight: 'SHIFT', ControlLeft: 'CTRL', Enter: 'ENTER', Tab: 'TAB' };
const keyLabel = (code: string) => KEYNAME[code] ?? code.replace(/^Key/, '').replace(/^Digit/, '');
const R = 46, CIRC = 2 * Math.PI * R;

export class QteRunner {
  private cur: Run | null = null;
  private el: HTMLDivElement | null = null;
  private ring!: SVGCircleElement;
  private closer!: HTMLDivElement;
  private cap!: HTMLDivElement;
  private meter!: HTMLDivElement;
  private meterFill!: HTMLDivElement;
  private labelEl!: HTMLDivElement;
  private resultEl!: HTMLDivElement;
  private last = 0;
  private prevScale = 1;
  private prevSound = 1;
  private fadeT = 0;

  constructor(private game: Game) {}

  get active() { return !!this.cur && !this.cur.done; }

  /** Show a prompt; resolves true on success. A new prompt replaces (fails) the current one. */
  run(s: QteSpec): Promise<boolean> {
    if (this.cur && !this.cur.done) this.finish(false, true);
    this.ensureDom();
    return new Promise((resolve) => {
      this.cur = { s, t: 0, prog: 0, done: false, resolve, pressT: -1 };
      this.last = performance.now();
      const eng = this.game.engine;
      this.prevScale = eng.timeScale;
      this.prevSound = Sound.timeScale;
      const slow = s.slow ?? (s.kind === 'tap' ? 0.35 : 0.6);
      eng.timeScale = Math.min(this.prevScale, slow);
      Sound.timeScale = Math.min(this.prevSound, 0.6 + slow * 0.4);
      // swallow a press that is still "fresh" from before the prompt (no instant wins)
      Input.consume(s.key);
      this.layout(s);
      try { Sound.play('slowmo_whoosh', { vol: 0.25 }); } catch { /* */ }
    });
  }

  /** abort the current prompt (counts as a fail, no sound) */
  cancel() { if (this.cur && !this.cur.done) this.finish(false, true); }

  private isDown(code: string) {
    if (code === 'ShiftLeft' || code === 'ShiftRight') return Input.isDown('ShiftLeft') || Input.isDown('ShiftRight');
    return Input.isDown(code);
  }
  private wasPressed(code: string) {
    if (code === 'ShiftLeft' || code === 'ShiftRight') return Input.wasPressed('ShiftLeft') || Input.wasPressed('ShiftRight');
    return Input.wasPressed(code);
  }

  /** every rendered frame */
  tick() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (this.fadeT > 0 && this.el) {
      this.fadeT -= dt;
      if (this.fadeT <= 0) this.el.style.display = 'none';
    }
    const r = this.cur;
    if (!r || r.done) return;
    const s = r.s;
    r.t += dt;
    const left = Math.max(0, 1 - r.t / s.sec);
    let held = false;
    if (s.kind === 'tap') {
      if (this.wasPressed(s.key)) {
        Input.consume(s.key);
        if (s.timing) {
          // the closing ring reaches the key cap at 75 % of the time; accept 62–92 %
          const k = r.t / s.sec;
          this.finish(k > 0.62 && k < 0.95);
        } else this.finish(true);
        return;
      }
    } else if (s.kind === 'mash') {
      const need = s.need ?? 8;
      if (this.wasPressed(s.key)) {
        Input.consume(s.key);
        r.prog += 1;
        r.pressT = 0;
        this.capPop();
        try { s.onPress?.(Math.min(1, r.prog / need)); } catch (e) { console.warn('[qte] onPress', e); }
      }
      r.prog = Math.max(0, r.prog - dt * need * 0.06);
      if (r.prog >= need) { this.finish(true); return; }
    } else {
      const need = s.need ?? 2;
      held = this.isDown(s.key);
      r.prog = held ? r.prog + dt : Math.max(0, r.prog - dt * 1.5);
      if (held) { try { s.onPress?.(Math.min(1, r.prog / need)); } catch { /* */ } }
      if (r.prog >= need) { this.finish(true); return; }
    }
    if (r.pressT >= 0) r.pressT += dt;
    const k = s.kind === 'mash' ? r.prog / (s.need ?? 8) : s.kind === 'hold' ? r.prog / (s.need ?? 2) : 1 - left;
    try { s.onTick?.(Math.min(1, k), held); } catch (e) { console.warn('[qte] onTick', e); }
    this.draw(r, left, held);
    if (r.t >= s.sec) this.finish(false);
  }

  private finish(ok: boolean, silent = false) {
    const r = this.cur;
    if (!r || r.done) return;
    r.done = true;
    this.cur = null;
    const eng = this.game.engine;
    eng.timeScale = this.prevScale;
    Sound.timeScale = this.prevSound;
    if (!silent) {
      try {
        if (ok) Sound.play(r.s.hit ?? 'anime_punch', { vol: 0.5 });
        else Sound.play('meme_wrong_buzzer', { vol: 0.35 });
      } catch { /* */ }
    }
    if (this.el) {
      this.resultEl.textContent = silent ? '' : ok ? '✓' : '✕';
      this.resultEl.style.opacity = silent ? '0' : '1';
      this.cap.style.background = ok ? '#ffffff' : '#d8d8d8';
      this.cap.style.transform = ok ? 'scale(1.12)' : 'scale(0.92)';
      this.el.style.opacity = '0';
      this.fadeT = 0.35;
    }
    r.resolve(ok);
  }

  // ------------------------------------------------------------------ DOM

  private ensureDom() {
    if (this.el) return;
    const el = document.createElement('div');
    el.id = 'qte';
    el.style.cssText = 'position:fixed;left:50%;top:60%;transform:translate(-50%,-50%);z-index:60;pointer-events:none;display:none;flex-direction:column;align-items:center;gap:14px;transition:opacity .3s ease;font-family:' + F.ui + ',sans-serif;';
    el.innerHTML = `
      <div style="position:relative;width:120px;height:120px;display:flex;align-items:center;justify-content:center">
        <svg width="120" height="120" viewBox="0 0 120 120" style="position:absolute;inset:0;transform:rotate(-90deg)">
          <circle cx="60" cy="60" r="${R}" fill="none" stroke="rgba(0,0,0,.35)" stroke-width="5"/>
          <circle data-ring cx="60" cy="60" r="${R}" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-dasharray="${CIRC}" stroke-dashoffset="0"/>
        </svg>
        <div data-closer style="position:absolute;left:50%;top:50%;width:64px;height:64px;border:3px solid #fff;border-radius:12px;transform:translate(-50%,-50%) scale(2.2);opacity:0"></div>
        <div data-cap style="position:relative;min-width:58px;height:58px;padding:0 12px;box-sizing:border-box;border-radius:10px;background:#f4f4f2;color:#141414;font-weight:800;font-size:24px;letter-spacing:.5px;display:flex;align-items:center;justify-content:center;box-shadow:0 5px 0 #9a9a96,0 8px 14px rgba(0,0,0,.35);transition:transform .08s ease"></div>
        <div data-res style="position:absolute;right:-6px;top:-6px;color:#fff;font-size:26px;font-weight:800;opacity:0;text-shadow:0 2px 4px rgba(0,0,0,.6)"></div>
      </div>
      <div data-meter style="width:220px;height:8px;border-radius:4px;background:rgba(0,0,0,.4);overflow:hidden"><div data-fill style="height:100%;width:0;background:#fff;border-radius:4px"></div></div>
      <div data-label style="color:#fff;font-size:26px;font-weight:700;text-shadow:0 2px 6px rgba(0,0,0,.75);white-space:nowrap"></div>`;
    document.body.appendChild(el);
    this.el = el;
    this.ring = el.querySelector('[data-ring]') as SVGCircleElement;
    this.closer = el.querySelector('[data-closer]') as HTMLDivElement;
    this.cap = el.querySelector('[data-cap]') as HTMLDivElement;
    this.meter = el.querySelector('[data-meter]') as HTMLDivElement;
    this.meterFill = el.querySelector('[data-fill]') as HTMLDivElement;
    this.labelEl = el.querySelector('[data-label]') as HTMLDivElement;
    this.resultEl = el.querySelector('[data-res]') as HTMLDivElement;
  }

  private layout(s: QteSpec) {
    const el = this.el!;
    this.fadeT = 0;
    el.style.display = 'flex';
    el.style.opacity = '1';
    this.cap.textContent = keyLabel(s.key);
    this.cap.style.background = '#f4f4f2';
    this.cap.style.transform = 'scale(1)';
    this.resultEl.style.opacity = '0';
    const verb = s.kind === 'mash' ? { th: 'รัว', en: 'MASH' } : s.kind === 'hold' ? { th: 'กดค้าง', en: 'HOLD' } : null;
    this.labelEl.textContent = (verb ? L(verb) + ' · ' : '') + L(s.label as any);
    this.meter.style.display = s.kind === 'mash' ? 'block' : 'none';
    this.meterFill.style.width = '0%';
    this.closer.style.opacity = s.kind === 'tap' && s.timing ? '1' : '0';
    this.ring.setAttribute('stroke-dashoffset', '0');
  }

  private capPop() {
    this.cap.style.transform = 'scale(0.9) translateY(3px)';
    this.cap.style.boxShadow = '0 2px 0 #9a9a96,0 4px 8px rgba(0,0,0,.35)';
    setTimeout(() => { this.cap.style.transform = 'scale(1)'; this.cap.style.boxShadow = '0 5px 0 #9a9a96,0 8px 14px rgba(0,0,0,.35)'; }, 70);
  }

  private draw(r: Run, left: number, held: boolean) {
    const s = r.s;
    if (s.kind === 'hold') {
      const k = Math.min(1, r.prog / (s.need ?? 2));
      this.ring.setAttribute('stroke-dashoffset', String(CIRC * (1 - k)));
      this.cap.style.transform = held ? 'scale(0.94) translateY(3px)' : 'scale(1)';
    } else {
      this.ring.setAttribute('stroke-dashoffset', String(CIRC * (1 - left)));
    }
    if (s.kind === 'mash') this.meterFill.style.width = `${Math.min(100, (r.prog / (s.need ?? 8)) * 100)}%`;
    if (s.kind === 'tap' && s.timing) {
      // the ring closes onto the key cap at 75 % of the time
      const k = Math.min(1, r.t / s.sec);
      const sc = Math.max(0.85, 2.2 - (k / 0.75) * 1.2);
      this.closer.style.transform = `translate(-50%,-50%) scale(${sc})`;
      this.closer.style.borderColor = k > 0.62 && k < 0.95 ? '#fff' : 'rgba(255,255,255,.55)';
    }
  }
}
