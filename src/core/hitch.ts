/* ============================================================================================
 * Hitch log: every frame slower than 50 ms is recorded with WHAT took the time, so a "it lags" report from a
 * real PC can be traced (the headless test browser renders on the CPU and can't reproduce real-GPU hitches).
 *   Hitch.begin(label) / Hitch.end(label)   time a labelled piece of work inside the frame (modules, views, render)
 *   Hitch.span(label, fn)                    same, wrapped
 *   Hitch.task(label, ms)                    report work done outside the frame (async loaders, decodes, uploads)
 * Long tasks between frames (PerformanceObserver 'longtask') are added too. In the Windows build the lines are
 * appended to %APPDATA%/Hia Phat/hiaphat-lag.txt by the app's local server (POST /__lag); F9 shows the path
 * (browser: the last lines + a download link).
 * Cost: two performance.now() per label per frame, nothing else unless a frame is slow.
 * ========================================================================================== */

const SLOW_MS = 50;

interface Rec { t: number; ms: number; cpu: number; top: string; between: string }

class HitchLog {
  private cur = new Map<string, number>();
  private open = new Map<string, number>();
  private outside: [string, number][] = [];
  private longs: number[] = [];
  private lines: string[] = [];
  private pending: string[] = [];
  private t0 = performance.now();
  private flushT = 0;
  /** coarse phase (menu / casino / wake / world …), set by the scenes */
  phase = 'boot';
  /** extra detail appended to the phase (e.g. the intro step) */
  detail: (() => string) | null = null;
  readonly recs: Rec[] = [];
  enabled = true;
  /** no log file endpoint (dev server / plain browser): keep the lines in memory only */
  private noSink = !/Electron\//.test(navigator.userAgent);

  constructor() {
    try {
      const po = new PerformanceObserver((l) => { for (const e of l.getEntries()) this.longs.push(Math.round(e.duration)); });
      po.observe({ type: 'longtask', buffered: true } as any);
    } catch { /* not supported */ }
    (window as any).__hitch = this;
    window.addEventListener('keydown', (e) => { if (e.key === 'F9') { e.preventDefault(); this.show(); } });
  }

  begin(label: string) { this.open.set(label, performance.now()); }
  end(label: string) {
    const t = this.open.get(label);
    if (t === undefined) return;
    this.cur.set(label, (this.cur.get(label) ?? 0) + performance.now() - t);
  }
  add(label: string, ms: number) { this.cur.set(label, (this.cur.get(label) ?? 0) + ms); }
  span<T>(label: string, fn: () => T): T { this.begin(label); try { return fn(); } finally { this.end(label); } }
  /** work outside the frame loop (promise callbacks, uploads in idle time …) */
  task(label: string, ms: number) { if (ms >= 8) this.outside.push([label, ms]); }

  /** engine: one frame finished. interval = time since the previous frame, cpu = this frame's own work */
  frame(intervalMs: number, cpuMs: number) {
    if (this.enabled && intervalMs > SLOW_MS && performance.now() - this.t0 > 1500) {
      const top = [...this.cur.entries()].filter(([, v]) => v >= 2).sort((a, b) => b[1] - a[1]).slice(0, 4)
        .map(([k, v]) => `${k} ${v.toFixed(0)}`).join(', ');
      const out = this.outside.sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} ${v.toFixed(0)}`);
      if (this.longs.length) out.push('longtask ' + this.longs.join('+'));
      const rec: Rec = { t: +((performance.now() - this.t0) / 1000).toFixed(1), ms: Math.round(intervalMs), cpu: Math.round(cpuMs), top, between: out.join(', ') };
      this.recs.push(rec);
      if (this.recs.length > 400) this.recs.shift();
      let ph = this.phase; try { const d = this.detail?.(); if (d) ph += '/' + d; } catch { /* */ }
      const line = `${rec.t}s [${ph}] frame ${rec.ms}ms (own ${rec.cpu}ms) ${top || '-'}${rec.between ? ' | between: ' + rec.between : ''}`;
      this.lines.push(line);
      if (this.lines.length > 400) this.lines.shift();
      this.pending.push(line);
    }
    this.cur.clear(); this.outside.length = 0; this.longs.length = 0;
    const now = performance.now();
    if (this.pending.length && now - this.flushT > 3000) { this.flushT = now; this.flush(); }
  }

  private flush() {
    const body = this.pending.join('\n') + '\n';
    this.pending = [];
    if (this.noSink) return;
    fetch('/__lag', { method: 'POST', body, keepalive: true }).then((r) => { if (!r.ok) this.noSink = true; }, () => { this.noSink = true; });
  }

  text() { return this.lines.join('\n'); }

  /** F9: where the log is (Windows build) or the log itself (browser) */
  async show() {
    let where = '';
    try { const r = await fetch('/__lagpath'); if (r.ok) where = await r.text(); } catch { /* browser */ }
    let el = document.getElementById('hp-hitch');
    if (el) { el.remove(); return; }
    el = document.createElement('div');
    el.id = 'hp-hitch';
    el.style.cssText = 'position:fixed;left:16px;top:16px;max-width:min(760px,90vw);max-height:60vh;overflow:auto;z-index:99999;'
      + 'background:rgba(0,0,0,.82);color:#fff;font:13px/1.45 ui-monospace,Consolas,monospace;padding:12px 14px;border-radius:6px;white-space:pre-wrap';
    const n = this.recs.length;
    el.textContent = (where ? `Lag log: ${where}\n` : 'Lag log (this session)\n') + `${n} slow frame${n === 1 ? '' : 's'} (> ${SLOW_MS} ms). F9 closes.\n\n` + (this.lines.slice(-40).join('\n') || '—');
    if (!where) {
      const a = document.createElement('a');
      a.textContent = '\nSave hiaphat-lag.txt';
      a.style.color = '#9cf';
      a.download = 'hiaphat-lag.txt';
      a.href = URL.createObjectURL(new Blob([this.text()], { type: 'text/plain' }));
      el.appendChild(a);
    }
    document.body.appendChild(el);
  }
}

export const Hitch = new HitchLog();
