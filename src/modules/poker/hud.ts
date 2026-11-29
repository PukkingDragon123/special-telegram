import * as THREE from 'three';
import { F } from '../../core/fonts';
import { T } from '../../core/lang';
import { Overlay } from '../../ui3d/overlay';
import type { TL } from '../../core/util';
import { UI } from './lines';

/* ============================================================================================
 * Poker HUD: one plain panel (pot / to call / your chips / your hand, a raise slider, four
 * buttons with their keys) and small name tags over the other players. Solid colours, one UI
 * font, no glow / gradients / outlines.
 * ========================================================================================== */

export type HudAct = 'fold' | 'check' | 'call' | 'raise' | 'allin';

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));

export class PokerHud {
  readonly root: HTMLDivElement;
  private info: HTMLDivElement;
  private handEl: HTMLDivElement;
  private oppEl: HTMLDivElement;
  private slider: HTMLInputElement;
  private amtEl: HTMLSpanElement;
  private btn: Record<HudAct, HTMLButtonElement>;
  private tags: HTMLDivElement[] = [];
  private tagLayer: HTMLDivElement;
  private wheel: (e: WheelEvent) => void;
  enabled = false;
  raiseMin = 0; raiseMax = 0; step = 100;
  onAct: ((a: HudAct, to: number) => void) | null = null;

  constructor(seats: number) {
    const css = document.createElement('style');
    css.textContent = `
.pk-hud{position:absolute;left:3vw;bottom:calc(9vh + 18px);width:min(430px,42vw);box-sizing:border-box;padding:12px 14px 14px;
  background:rgba(14,12,11,.84);border:1px solid rgba(255,255,255,.12);border-radius:10px;color:#f2ede4;
  font:500 clamp(13px,1vw,15px) ${F.ui};pointer-events:auto;user-select:none;opacity:0;transform:translateY(8px);transition:opacity .35s,transform .35s}
.pk-hud.on{opacity:1;transform:none}
.pk-row{display:flex;justify-content:space-between;gap:10px;margin-bottom:6px}
.pk-row b{font-weight:700;color:#fff}
.pk-lab{color:#b9b1a4;margin-right:6px}
.pk-hand{margin:2px 0 10px;color:#fff;font-weight:600}
.pk-opp{margin:0 0 10px;padding:6px 0 0;border-top:1px solid rgba(255,255,255,.1);font-size:.9em}
.pk-opp div{display:flex;justify-content:space-between;gap:8px;line-height:1.55}
.pk-opp .f{opacity:.45}
.pk-opp .a{color:#e8c46a}
.pk-opp em{font-style:normal;color:#b9b1a4}
.pk-turn{color:#e8c46a;font-weight:700}
.pk-sl{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.pk-sl input{flex:1;accent-color:#d9b35c}
.pk-sl span{min-width:72px;text-align:right;font-weight:700}
.pk-btns{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.pk-btns button{font:600 clamp(12px,.92vw,14px) ${F.ui};color:#f4efe6;background:#2a2622;border:1px solid rgba(255,255,255,.16);border-radius:7px;
  padding:8px 4px 7px;cursor:pointer;line-height:1.25}
.pk-btns button:hover:not(:disabled){background:#3a342e}
.pk-btns button:disabled{opacity:.38;cursor:default}
.pk-btns button.fold{background:#3a1d1a}
.pk-btns kbd{display:inline-block;margin-top:3px;padding:0 5px;border:1px solid rgba(255,255,255,.4);border-bottom-width:2px;border-radius:4px;font:600 11px ${F.ui};color:#d8d2c8}
.pk-help{margin-top:8px;color:#9d968b;font-size:.86em}
.pk-tag{position:absolute;transform:translate(-50%,-100%);padding:4px 9px;border-radius:6px;background:rgba(10,9,8,.72);color:#f2ede4;
  font:500 12px ${F.ui};white-space:nowrap;text-align:center;pointer-events:none;transition:opacity .3s}
.pk-tag b{display:block;font-weight:700;font-size:13px}
.pk-tag i{font-style:normal;color:#e8c46a}
.pk-tag.out{opacity:.45}
.pk-tag.act{outline:1px solid #e8c46a}`;
    const root = (this.root = document.createElement('div'));
    root.className = 'pk-hud';
    root.appendChild(css);
    this.info = document.createElement('div');
    this.handEl = document.createElement('div'); this.handEl.className = 'pk-hand';
    this.oppEl = document.createElement('div'); this.oppEl.className = 'pk-opp';
    const sl = document.createElement('div'); sl.className = 'pk-sl';
    this.slider = document.createElement('input'); this.slider.type = 'range';
    this.amtEl = document.createElement('span');
    sl.append(this.slider, this.amtEl);
    const btns = document.createElement('div'); btns.className = 'pk-btns';
    const mk = (a: HudAct, key: string) => {
      const b = document.createElement('button'); b.className = a;
      b.addEventListener('click', (e) => { e.stopPropagation(); this.fire(a); });
      b.dataset.key = key;
      btns.appendChild(b);
      return b;
    };
    this.btn = { fold: mk('fold', 'F'), check: mk('check', 'C'), call: mk('call', 'C'), raise: mk('raise', 'R'), allin: mk('allin', 'A') };
    this.btn.call.style.display = 'none';
    const help = document.createElement('div'); help.className = 'pk-help';
    help.textContent = T({ th: 'กด Q ค้างไว้เพื่อดูไพ่ · ล้อเมาส์ปรับจำนวน', en: 'Hold Q to look at your cards · mouse wheel sets the amount' });
    root.append(this.info, this.handEl, this.oppEl, sl, btns, help);
    this.slider.addEventListener('input', () => this.showAmt());
    this.wheel = (e: WheelEvent) => { if (!this.enabled) return; this.nudge(e.deltaY < 0 ? 1 : -1); };
    addEventListener('wheel', this.wheel, { passive: true });
    this.tagLayer = document.createElement('div');
    this.tagLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none';
    for (let i = 0; i < seats; i++) { const t = document.createElement('div'); t.className = 'pk-tag'; t.style.opacity = '0'; this.tagLayer.appendChild(t); this.tags.push(t); }
    const host = Overlay.root ?? document.body;
    host.append(this.tagLayer, root);
  }

  private label(b: HTMLButtonElement, text: string) { b.innerHTML = `${esc(text)}<br><kbd>${b.dataset.key}</kbd>`; }

  fire(a: HudAct) {
    if (!this.enabled) return;
    if (a === 'check' && this.btn.check.style.display === 'none') a = 'call';
    if (a === 'call' && this.btn.call.style.display === 'none') a = 'check';
    if (this.btn[a].disabled) return;
    this.onAct?.(a, Number(this.slider.value));
  }

  nudge(dir: number) {
    const v = Math.max(this.raiseMin, Math.min(this.raiseMax, Number(this.slider.value) + dir * this.step));
    this.slider.value = String(v);
    this.showAmt();
  }

  private showAmt() {
    const v = Number(this.slider.value);
    this.amtEl.textContent = fmt(v);
    this.label(this.btn.raise, `${T(UI.raise)} ${fmt(v)}`);
  }

  /** refresh the panel for the hero's state */
  set(o: { pot: number; toCall: number; stack: number; hand: string; street: string; yourTurn: boolean; canRaise: boolean; raiseMin: number; raiseMax: number; step: number; curBet: number;
    others?: { name: string; stack: number; act: string; folded: boolean; active: boolean }[] }) {
    this.enabled = o.yourTurn;
    this.root.classList.add('on');
    this.info.innerHTML =
      `<div class="pk-row"><span><span class="pk-lab">${esc(T(UI.pot))}</span><b>${fmt(o.pot)}</b></span><span>${esc(o.street)}</span></div>` +
      `<div class="pk-row"><span><span class="pk-lab">${esc(T(UI.stack))}</span><b>${fmt(o.stack)}</b></span>` +
      (o.yourTurn ? `<span class="pk-turn">${esc(T(UI.yourTurn))}${o.toCall > 0 ? ` · ${esc(T(UI.toCall))} ${fmt(o.toCall)}` : ''}</span>` : `<span class="pk-lab">${esc(T(UI.wait))}</span>`) + '</div>';
    this.handEl.textContent = o.hand ? `${T(UI.hand)}: ${o.hand}` : '';
    this.oppEl.innerHTML = (o.others ?? []).map((p) =>
      `<div class="${p.folded ? 'f' : p.active ? 'a' : ''}"><span>${esc(p.name)}</span><span><em>${esc(p.act)}</em> ${fmt(p.stack)}</span></div>`).join('');
    const call = o.toCall > 0;
    this.btn.check.style.display = call ? 'none' : '';
    this.btn.call.style.display = call ? '' : 'none';
    this.label(this.btn.fold, T(UI.fold));
    this.label(this.btn.check, T(UI.check));
    this.label(this.btn.call, `${T(UI.call)} ${fmt(Math.min(o.toCall, o.stack))}`);
    this.label(this.btn.allin, `${T(UI.allin)} ${fmt(o.stack)}`);
    const keepV = Number(this.slider.value);
    this.raiseMin = o.raiseMin; this.raiseMax = o.raiseMax; this.step = o.step;
    this.slider.min = String(o.raiseMin); this.slider.max = String(Math.max(o.raiseMin, o.raiseMax)); this.slider.step = String(o.step);
    if (!(keepV >= o.raiseMin && keepV <= o.raiseMax)) this.slider.value = String(o.raiseMin);
    this.showAmt();
    if (o.curBet === 0) this.btn.raise.innerHTML = `${esc(T(UI.bet))} ${fmt(Number(this.slider.value))}<br><kbd>R</kbd>`;
    for (const k of Object.keys(this.btn) as HudAct[]) this.btn[k].disabled = !o.yourTurn;
    this.btn.raise.disabled = !o.yourTurn || !o.canRaise;
    this.slider.disabled = !o.yourTurn || !o.canRaise;
  }

  /** name tag over seat i (screen position from a world point) */
  tag(i: number, p: THREE.Vector3 | null, cam: THREE.Camera, name: TL, stack: number, act: string, folded: boolean, active: boolean) {
    const t = this.tags[i];
    if (!t) return;
    if (!p) { t.style.opacity = '0'; return; }
    const v = _v.copy(p).project(cam);
    if (v.z > 1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1) { t.style.opacity = '0'; return; }
    t.style.opacity = folded ? '.45' : '1';
    t.style.left = `${((v.x + 1) / 2) * 100}%`;
    t.style.top = `${((1 - v.y) / 2) * 100}%`;
    const html = `<b>${esc(T(name))}</b>${fmt(stack)}${act ? ` · <i>${esc(act)}</i>` : ''}`;
    if (t.innerHTML !== html) t.innerHTML = html;
    t.classList.toggle('act', active);
  }

  dispose() {
    removeEventListener('wheel', this.wheel);
    this.root.remove();
    this.tagLayer.remove();
  }
}
const _v = new THREE.Vector3();
