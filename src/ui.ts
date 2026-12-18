// HUD, input handling, minimap and 2D overlay.
import { DEFS, LEADERS, nm, TEAM_COLORS, TECH_LIST, TECHS, TechDef, UnitDef } from './defs';
import { CELL } from './map';
import { Game, SUPPLY_R, Team, Unit, Wreck, TICK } from './sim';
import { Renderer } from './render';
import { Audio } from './audio';
import { angDiff, clamp, fmtTime } from './util';

type Mode = null | 'fight' | 'patrol' | 'guard' | 'repair' | 'reclaim' | 'move' | 'bombard';
const $ = (id: string) => document.getElementById(id)!;
const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');

export interface UICallbacks { pause(): void; speed(d: number): void }

export class UI {
  game: Game; r: Renderer; me: Team; audio: Audio; icons: Record<string, string>; cb: UICallbacks;
  selected = new Set<Unit>();
  mode: Mode = null; placing: UnitDef | null = null;
  private groups: Unit[][] = [];
  private keys = new Set<string>();
  private mx = 0; private my = 0; private inside = false;
  private drag: { x: number; y: number; on: boolean } | null = null;
  private placeStart: { cx: number; cz: number } | null = null;
  private pan: { x: number; y: number; rot: boolean } | null = null;
  private lastClick = { t: 0, u: null as Unit | null };
  private lastGroupTap = { t: 0, n: -1 };
  private ov: HTMLCanvasElement; private ctx: CanvasRenderingContext2D;
  private mm: HTMLCanvasElement; private mctx: CanvasRenderingContext2D; private mmBase: HTMLCanvasElement; private mmFog: HTMLCanvasElement; private mmFogImg: ImageData;
  private hudT = 0; private mmT = 0;
  private pings: { x: number; z: number; t: number; c: string }[] = [];
  private lastAlert = -999;
  private tmp = { x: 0, y: 0, ok: false };
  private disposers: (() => void)[] = [];
  /** touch device: gestures replace the mouse, hit targets are larger, an on-screen toolbar replaces the hotkeys */
  mobile = document.body.classList.contains('mobile');
  private tch: { x: number; y: number; lx: number; ly: number; t: number; moved: boolean; box: boolean } | null = null;
  private pinch: { d: number; a: number; cx: number; cy: number } | null = null; private lpTimer = 0; private boxMode = false; private suppress = 0;
  private tipT = 0; private fpWas = false;
  /** the unit the player is driving in first person, the trigger bits and the touch stick */
  ctlU: Unit | null = null; private fireBits = 0; private stick = { fwd: 0, side: 0 }; private locked = false;
  private lastTap = { t: 0, x: 0, y: 0, u: null as Unit | null };
  panelKey = '';
  private idleIdx = 0; private heat = 0; private lastCiv = -999; private showSupply = false;

  constructor(game: Game, r: Renderer, me: Team, audio: Audio, icons: Record<string, string>, cb: UICallbacks) {
    this.game = game; this.r = r; this.me = me; this.audio = audio; this.icons = icons; this.cb = cb;
    this.ov = $('overlay') as HTMLCanvasElement; this.ctx = this.ov.getContext('2d')!;
    this.mm = $('minimap') as HTMLCanvasElement; this.mctx = this.mm.getContext('2d')!;
    const n = game.map.n;
    this.mmBase = document.createElement('canvas'); this.mmBase.width = this.mmBase.height = n;
    this.mmFog = document.createElement('canvas'); this.mmFog.width = this.mmFog.height = n;
    this.mmFogImg = this.mmFog.getContext('2d')!.createImageData(n, n);
    this.drawMinimapBase();
    this.bind();
    r.onEvent = (e, vis) => this.onEvent(e, vis);
    this.resize();
  }
  dispose() { for (const d of this.disposers) d(); this.r.onEvent = null; $('info').innerHTML = ''; $('buildgrid').innerHTML = ''; $('orders').innerHTML = ''; $('toasts').innerHTML = ''; }
  resize() { this.ov.width = window.innerWidth; this.ov.height = window.innerHeight; }

  private on<K extends keyof WindowEventMap>(t: EventTarget, ev: K | string, fn: (e: any) => void, opts?: AddEventListenerOptions) {
    t.addEventListener(ev, fn as EventListener, opts); this.disposers.push(() => t.removeEventListener(ev, fn as EventListener, opts));
  }

  toast(msg: string, cls = '') {
    const el = document.createElement('div'); el.className = 'toast ' + cls; el.textContent = msg;
    const box = $('toasts'); box.appendChild(el); while (box.children.length > 4) box.firstChild!.remove();
    setTimeout(() => el.remove(), 4000);
  }

  private onEvent(e: any, vis: boolean) {
    const c = this.r.cam, a = this.audio;
    // Use the camera's right axis, including free look. Keep unseen global cues centred.
    const right = this.r.camera.matrixWorld.elements, dx = e.x - c.x, dz = e.z - c.z;
    const distance = Math.hypot(dx, dz);
    const lateral = dx * right[0] + dz * right[2];
    a.locate(vis ? clamp(lateral / Math.max(18, distance, c.dist * 0.48), -0.88, 0.88) : 0, vis ? distance : 0);
    const v = vis ? clamp(1.25 - distance / (c.dist * 1.4 + 150), 0, 1) * clamp(600 / c.dist, 0.25, 1) : 0;
    // battle heat drives the score: what you can see counts, your own losses count double
    const own = e.u && e.u.team === this.me;
    if (vis || own) this.heat += (e.t === 'beam' ? 0.12 : e.t === 'muzzle' ? 0.22 : e.t === 'boom' ? 0.25 : e.t === 'die' ? (own ? 2.2 : 1.2) : e.t === 'alert' && own ? (e.u.def.commander ? 6 : 1.5) : 0);
    const me = this.me, fac = me.fac;
    switch (e.t) {
      case 'beam': a.gun(v, e.size > 11); break;
      case 'muzzle': if (e.k === 'cannon') a.cannon(v, e.size > 1.5); else if (e.k === 'launch') { a.boom(Math.max(v, 0.25), 26); } else if (e.k === 'thump') a.thump(v); else a.missile(v); break;
      case 'boom': a.boom(v * 0.8, e.size); break;
      case 'die':
        if (!e.u.def.inf) a.boom(v, e.size * 2);
        if (e.u.team === me && e.u.def.cls === 'building' && e.u.built) this.toast(nm(e.u.def, fac) + ' destroyed', 'bad');
        break;
      case 'built': if (e.u.team === me && (e.u.def.cls === 'building' || e.u.def.tier > 1)) { a.ui('done'); if (e.u.def.tier > 1 || e.u.def.factory || e.u.def.lab) this.toast(nm(e.u.def, fac) + ' complete', 'good'); } break;
      case 'collapse': if (e.k === 'bridge') { a.boom(Math.max(v, 0.3), 40); this.toast(this.game.map.bridges[e.n].name + ' is down — vehicles cannot cross there', 'bad'); this.drawMinimapBase(); break; }
        if (e.k === 'part') { a.boom(v, 16); break; } a.boom(Math.max(v, 0.12), 34); if (v > 0.2 || e.civ.kind >= 4) this.toast(e.civ.name + ' destroyed', 'bad'); break;
      case 'tech':
        if (e.team === me) { a.ui('done'); this.toast((e.tech.sat ? 'In orbit: ' : 'Research complete: ') + e.tech.name.replace('Launch ', ''), 'good'); this.panelKey = ''; }
        else if (e.tech.sat) { a.ui('alert'); this.toast('Enemy satellite in orbit — ' + (e.tech.sat === 1 ? 'your positions are exposed' : 'their artillery is now guided'), 'bad'); }
        break;
      case 'launch': a.boom(Math.max(v, 0.35), 40); break;
      case 'civ':
        if (this.game.tick - this.lastCiv > 12 * TICK) {
          this.lastCiv = this.game.tick;
          if (e.team === me) this.toast('Your fire is killing civilians — backers are pulling support', 'bad');
          else if (fac === 0) this.toast('Civilians are dying under enemy fire', 'bad');
        }
        break;
      case 'season': {
        const tips: Record<string, string> = {
          'Winter': 'Winter. Troops beyond reach of a base freeze; armour bogs down in deep snow.',
          'Spring thaw': 'The thaw. Mud swallows anything that leaves the roads — wheels worst of all.',
          'Spring': 'The ground is drying out.', 'Summer': 'Summer. Dry ground, long reach — and fires spread fast.',
          'Autumn': 'Autumn.', 'Autumn mud': 'Autumn rains. The mud is back; keep to the roads.',
        };
        this.toast(tips[e.k] || e.k, e.k === 'Winter' || e.k.includes('mud') || e.k.includes('thaw') ? 'bad' : ''); a.ui('alert');
        break;
      }
      case 'alert':
        if (e.u.team === this.me && this.game.tick - this.lastAlert > 8 * TICK) {
          const p = this.tmp; this.r.project(e.x, e.y, e.z, p);
          const off = !p.ok || p.x < 0 || p.y < 0 || p.x > innerWidth || p.y > innerHeight;
          if (off) { this.lastAlert = this.game.tick; a.ui('alert'); this.toast((e.u.def.commander ? LEADERS[fac].toUpperCase() + '’S COMMAND POST' : e.u.def.cls === 'building' ? 'Base' : 'Units') + ' under attack!', 'bad'); }
          this.pings.push({ x: e.x, z: e.z, t: 2.5, c: '#ff4030' });
        }
        break;
    }
  }

  // ───────────── picking ─────────────
  private unitAt(sx: number, sy: number, filter?: (u: Unit) => boolean): Unit | null {
    const p = this.tmp, cam = this.r.camera, f = innerHeight / (2 * Math.tan(cam.fov * Math.PI / 360));
    let best: Unit | null = null, bd = 1e9;
    for (const u of this.game.units) {
      if (u.dead || !this.r.shown(u) || (filter && !filter(u))) continue;
      this.r.project(u.x, u.y + u.def.h * 0.4, u.z, p); if (!p.ok) continue;
      const dist = cam.position.distanceTo({ x: u.x, y: u.y, z: u.z } as any);
      const rad = Math.max(this.mobile ? 26 : 11, u.def.r * f / dist * 1.1), d = Math.hypot(p.x - sx, p.y - sy);
      if (d < rad && d < bd) { bd = d; best = u; }
    }
    return best;
  }
  private wreckAt(sx: number, sy: number): Wreck | null {
    const p = this.tmp; let best: Wreck | null = null, bd = 22;
    for (const w of this.game.wrecks) {
      if (!(this.me.vis[this.game.map.cellOf(w.x, w.z)] & 1)) continue;
      this.r.project(w.x, w.y + 1, w.z, p); if (!p.ok) continue;
      const d = Math.hypot(p.x - sx, p.y - sy); if (d < bd) { bd = d; best = w; }
    }
    return best;
  }
  private mine(): Unit[] { const a: Unit[] = []; for (const u of this.selected) if (u.team === this.me && !u.dead) a.push(u); return a; }

  private select(us: Unit[], add: boolean) {
    if (!add) this.selected.clear();
    for (const u of us) this.selected.add(u);
    this.placing = null; this.mode = null; this.panelKey = '';
  }

  // ───────────── input ─────────────
  private bind() {
    const cv = $('gl');
    this.on(cv, 'contextmenu', e => e.preventDefault());
    // first-person controls on screen: a button to take or hand back the unit, and for touch a movement stick and triggers
    this.on($('fpCtl'), 'click', () => { this.control(!this.ctlU); ($('fpCtl') as HTMLElement).blur(); });
    const stickEl = $('fpStick'), knob = stickEl.firstElementChild as HTMLElement;
    const stickMove = (e: TouchEvent) => {
      e.preventDefault(); const t = e.targetTouches[0], b = stickEl.getBoundingClientRect(), R0 = b.width / 2;
      if (!t) { this.stick.fwd = this.stick.side = 0; knob.style.transform = ''; return; }
      let sx = (t.clientX - b.left - R0) / R0, sy = (t.clientY - b.top - R0) / R0; const m = Math.hypot(sx, sy); if (m > 1) { sx /= m; sy /= m; }
      this.stick.side = Math.abs(sx) < 0.15 ? 0 : sx; this.stick.fwd = Math.abs(sy) < 0.15 ? 0 : -sy; knob.style.transform = `translate(${sx * R0 * 0.6}px, ${sy * R0 * 0.6}px)`;
    };
    for (const ev of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) this.on(stickEl, ev, stickMove, { passive: false });
    for (const [id, bitv] of [['fpFire', 1], ['fpAlt', 2]] as [string, number][]) {
      this.on($(id), 'touchstart', (e: TouchEvent) => { e.preventDefault(); this.audio.init(); this.fireBits |= bitv; }, { passive: false });
      for (const ev of ['touchend', 'touchcancel']) this.on($(id), ev, (e: TouchEvent) => { e.preventDefault(); this.fireBits &= ~bitv; }, { passive: false });
    }
    this.on($('minimap'), 'contextmenu', e => e.preventDefault());
    this.on(window, 'mousemove', (e: MouseEvent) => {
      this.mx = e.clientX; this.my = e.clientY; this.inside = true;
      if (this.r.fp && document.pointerLockElement === cv) { const L = this.r.fpLook, k = L.fov / 68 * 0.0024; L.yaw -= e.movementX * k; L.pitch -= e.movementY * k; }
      else if (this.pan && this.r.fp) { const L = this.r.fpLook, k = L.fov / 68 * 0.004; L.yaw -= (e.clientX - this.pan.x) * k; L.pitch -= (e.clientY - this.pan.y) * k; this.pan.x = e.clientX; this.pan.y = e.clientY; }
      else if (this.pan) {
        const c = this.r.cam, dx = e.clientX - this.pan.x, dy = e.clientY - this.pan.y;
        if (this.pan.rot) { c.yaw -= dx * 0.006; c.pitch += dy * 0.004; }
        else {
          const k = c.dist * 0.0021, cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
          c.x -= (dx * cs + dy * sn) * k; c.z -= (-dx * sn + dy * cs) * k;
        }
        this.pan.x = e.clientX; this.pan.y = e.clientY;
      }
      if (this.drag && !this.drag.on && Math.hypot(e.clientX - this.drag.x, e.clientY - this.drag.y) > 6) this.drag.on = true;
    });
    this.on(document, 'mouseleave', () => { this.inside = false; });
    this.on(cv, 'mousedown', (e: MouseEvent) => {
      this.audio.init();
      if (this.r.fp) { // first person: any drag looks around; in control the buttons are the triggers
        if (this.ctlU) { this.fireBits |= e.button === 2 ? 2 : e.button === 0 ? 1 : 0; if (!this.mobile && document.pointerLockElement !== cv) (cv as any).requestPointerLock?.(); }
        this.pan = { x: e.clientX, y: e.clientY, rot: false }; e.preventDefault(); return;
      }
      if (e.button === 1) { this.pan = { x: e.clientX, y: e.clientY, rot: e.altKey || e.ctrlKey }; e.preventDefault(); return; }
      if (e.button === 0) {
        if (this.placing) { const c = this.placeCell(e.clientX, e.clientY); if (c) this.placeStart = c; return; }
        if (this.mode) { this.modeClick(e); return; }
        this.drag = { x: e.clientX, y: e.clientY, on: false };
      } else if (e.button === 2) {
        if (this.placing || this.mode) { this.placing = null; this.mode = null; this.panelKey = ''; return; }
        this.rightClick(e.clientX, e.clientY, e.shiftKey);
      }
    });
    this.on(window, 'mouseup', (e: MouseEvent) => {
      if (this.r.fp) this.fireBits &= ~(e.button === 2 ? 2 : e.button === 0 ? 1 : 0);
      if (e.button === 1 || this.r.fp) { this.pan = null; this.drag = null; return; }
      if (e.button !== 0) return;
      if (this.placing && this.placeStart) { this.commitPlace(e); this.placeStart = null; return; }
      const d = this.drag; this.drag = null; if (!d) return;
      if (d.on) this.boxSelect(d.x, d.y, e.clientX, e.clientY, e.shiftKey);
      else {
        const u = this.unitAt(e.clientX, e.clientY);
        const now = performance.now();
        // a click on an enemy with armed units selected is an attack order (Alt-click to inspect the enemy instead)
        if (u && u.team.ally !== this.me.ally && !u.def.neutral && !e.altKey && this.armed()) { this.rightClick(e.clientX, e.clientY, e.shiftKey); this.lastClick = { t: now, u: null }; return; }
        if (u && u.team === this.me && this.lastClick.u && this.lastClick.u.def === u.def && now - this.lastClick.t < 350) {
          const p = this.tmp, all: Unit[] = [];
          for (const o of this.game.units) if (o.team === this.me && o.def === u.def && !o.dead) { this.r.project(o.x, o.y, o.z, p); if (p.ok && p.x > 0 && p.y > 0 && p.x < innerWidth && p.y < innerHeight) all.push(o); }
          this.select(all, e.shiftKey);
        } else if (u) {
          if (e.shiftKey && this.selected.has(u)) { this.selected.delete(u); this.panelKey = ''; } else this.select([u], e.shiftKey && u.team === this.me);
        } else if (!e.shiftKey) this.select([], false);
        this.lastClick = { t: now, u };
      }
    });
    this.on(cv, 'wheel', (e: WheelEvent) => {
      e.preventDefault();
      if (this.r.fp) { this.r.fpLook.fov *= Math.exp(e.deltaY * 0.001); return; }
      const c = this.r.cam, before = this.r.pick(e.clientX, e.clientY), k = Math.exp(e.deltaY * 0.0012);
      const nd = clamp(c.dist * k, 20, 1500);
      if (before && e.deltaY < 0) { const f = 1 - nd / c.dist; c.x += (before.x - c.x) * f; c.z += (before.z - c.z) * f; }
      c.dist = nd;
    }, { passive: false });
    this.on(window, 'keydown', (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT') return;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      this.keys.add(k);
      if (e.repeat) return;
      if (this.ctlU) { // driving a unit: the keyboard belongs to it, not to the command menu
        if (k === 'c' || k === 'Enter' || k === 'Escape') this.control(false);
        else if (k === 'f') { this.control(false); this.toggleFP(); }
        else if (k === 'Tab') { e.preventDefault(); this.control(false); this.cycleFP(e.shiftKey ? -1 : 1); this.control(true, true); }
        else if (k === 't') { this.r.flir = !this.r.flir; }
        else if (k === ' ') { e.preventDefault(); this.cb.pause(); }
        return;
      }
      if (this.r.fp && (k === 'c' || k === 'Enter')) { this.control(true); return; }
      if (k >= '0' && k <= '9') {
        const n = +k;
        if (e.ctrlKey || e.metaKey) { this.groups[n] = this.mine(); e.preventDefault(); this.toast('Group ' + n + ' set'); }
        else if (this.groups[n]) {
          const us = this.groups[n] = this.groups[n].filter(u => !u.dead);
          this.select(us, e.shiftKey);
          const now = performance.now();
          if (us.length && this.lastGroupTap.n === n && now - this.lastGroupTap.t < 400) { let x = 0, z = 0; for (const u of us) { x += u.x; z += u.z; } this.r.cam.x = x / us.length; this.r.cam.z = z / us.length; }
          this.lastGroupTap = { t: now, n };
        }
        return;
      }
      switch (k) {
        case 'a': this.setMode('fight'); break;
        case 'p': this.setMode('patrol'); break;
        case 'b': this.setMode('bombard'); break;
        case 'g': this.setMode('guard'); break;
        case 'r': this.setMode('repair'); break;
        case 'e': this.setMode('reclaim'); break;
        case 'm': this.setMode('move'); break;
        case 't': this.r.flir = !this.r.flir; this.toast(this.r.flir ? (this.r.composer ? 'Thermal drone feed' : 'Thermal view needs Medium or High graphics') : 'Daylight camera'); break;
        case 'v': this.showSupply = !this.showSupply; this.toast('Supply range overlay ' + (this.showSupply ? 'on' : 'off')); break;
        case 's': for (const u of this.mine()) { this.game.clearOrders(u); if (u.def.factory) u.queue.length = 0; } this.audio.ui('click'); break;
        case 'f': this.toggleFP(); break;
        case 'h': { const p = this.me.prime; if (p) { this.select([p], false); this.r.cam.x = p.x; this.r.cam.z = p.z; } break; }
        case 'Tab': {
          e.preventDefault();
          if (this.r.fp) { this.cycleFP(e.shiftKey ? -1 : 1); break; }
          const idle = this.game.units.filter(u => u.team === this.me && u.built && u.def.bp && !u.def.factory && !u.orders.length);
          if (idle.length) { const u = idle[this.idleIdx++ % idle.length]; this.select([u], false); this.r.cam.x = u.x; this.r.cam.z = u.z; } else this.toast('No idle builders');
          break;
        }
        case 'Delete': for (const u of this.mine()) if (!u.def.commander) this.game.kill(u, null); this.selected.clear(); this.panelKey = ''; break;
        case 'Escape':
          if (this.r.fp) { this.toggleFP(); break; }
          if (this.placing || this.mode) { this.placing = null; this.mode = null; this.panelKey = ''; } else this.cb.pause();
          break;
        case ' ': e.preventDefault(); this.cb.pause(); break;
        case '+': case '=': this.cb.speed(1); break;
        case '-': case '_': this.cb.speed(-1); break;
      }
    });
    this.on(window, 'keyup', (e: KeyboardEvent) => { this.keys.delete(e.key.length === 1 ? e.key.toLowerCase() : e.key); });
    this.on(window, 'blur', () => { this.keys.clear(); this.pan = null; this.drag = null; });
    if (this.mobile) this.bindTouch(cv);
    // minimap
    const mmv = (e: { clientX: number; clientY: number }) => {
      const b = this.mm.getBoundingClientRect(), S = this.game.map.size;
      return { x: clamp((e.clientX - b.left) / b.width, 0, 1) * S, z: clamp((e.clientY - b.top) / b.height, 0, 1) * S };
    };
    let mmDown = false;
    this.on(this.mm, 'mousedown', (e: MouseEvent) => {
      const p = mmv(e);
      if (e.button === 0) {
        if (this.mode === 'bombard') { this.bombard(p.x, p.z, e.shiftKey); this.mode = null; this.panelKey = ''; }
        else if (this.mode && this.mode !== 'guard' && this.mode !== 'repair' && this.mode !== 'reclaim') { this.game.moveGroup(this.mine(), p.x, p.z, this.mode as any, e.shiftKey); this.mode = null; this.panelKey = ''; }
        else { mmDown = true; this.r.cam.x = p.x; this.r.cam.z = p.z; }
      } else if (e.button === 2) this.groundOrder(p.x, p.z, e.shiftKey);
    });
    this.on(window, 'mousemove', (e: MouseEvent) => { if (mmDown) { const p = mmv(e); this.r.cam.x = p.x; this.r.cam.z = p.z; } });
    this.on(window, 'mouseup', () => { mmDown = false; });
    const mmTouch = (e: TouchEvent) => { e.preventDefault(); const t = e.touches[0]; if (!t) return; const p = mmv(t);
      if (e.type === 'touchstart' && this.mode && this.mode !== 'guard' && this.mode !== 'repair' && this.mode !== 'reclaim') { this.game.moveGroup(this.mine(), p.x, p.z, this.mode as any, false); this.mode = null; this.panelKey = ''; return; }
      this.r.cam.x = p.x; this.r.cam.z = p.z; };
    this.on(this.mm, 'touchstart', mmTouch, { passive: false }); this.on(this.mm, 'touchmove', mmTouch, { passive: false });
    this.on($('btnPause'), 'click', () => this.cb.pause());
    this.on($('spdUp'), 'click', () => this.cb.speed(1));
    this.on($('spdDown'), 'click', () => this.cb.speed(-1));
  }

  /** drop into (or climb out of) the first-person view of the selected unit; it keeps following its orders */
  toggleFP() {
    const r = this.r;
    if (r.fp) { this.control(false); r.setFP(null); this.panelKey = ''; this.audio.ui('click'); return; }
    const u = this.mine().find(x => x.built && !x.inFactory && !x.def.neutral);
    if (!u) { this.toast('Select one of your units first'); return; }
    this.placing = null; this.mode = null; this.select([u], false); r.setFP(u); this.audio.ui('click');
    this.toast(this.mobile ? 'First person — drag to look, pinch to zoom, View to return' + (Game.canControl(u) ? '. Tap Take control to fight as this unit' : '') : 'First person — drag to look, wheel to zoom, Tab next unit, F or Esc to return' + (Game.canControl(u) ? '. Press C to take control' : ''));
  }
  /** take over (or hand back) the unit we are riding with: it stops following orders and does what the player does */
  control(on: boolean, quiet = false) {
    const cv = $('gl'), u = this.r.fp;
    if (!on) {
      const c = this.ctlU; if (!c) return;
      c.ctl = null; this.ctlU = null; this.fireBits = 0; this.stick.fwd = this.stick.side = 0; this.r.fpLook.yaw = 0; this.r.fpLook.pitch = 0;
      if (document.pointerLockElement === cv) document.exitPointerLock();
      this.locked = false; if (!quiet) this.toast('Control released — the unit is back under orders');
      return;
    }
    if (!u || this.ctlU === u) return;
    if (!Game.canControl(u)) { if (!quiet) this.toast(u.def.cls === 'air' ? 'Aircraft and drones fly themselves — ride along only' : 'This unit cannot be controlled directly'); return; }
    this.game.clearOrders(u);
    u.ctl = { fwd: 0, side: 0, yaw: u.turret, pitch: 0, fire: 0, run: false }; this.ctlU = u; this.fireBits = 0;
    this.r.fpLook.yaw = u.turret; this.r.fpLook.pitch = 0;
    if (!this.mobile) try { (cv as any).requestPointerLock?.(); } catch { /* look by dragging instead */ }
    const w = u.def.weapons, veh = !u.def.inf && u.def.cls === 'ground';
    if (!quiet) this.toast(this.mobile ? 'You have control — left stick to move, drag to aim, FIRE to shoot' : 'You have control — ' + (u.def.cls === 'building' ? '' : veh ? 'W/S throttle, A/D steer, ' : 'WASD to move, Shift to run, ') + 'mouse to aim, left button fires' + (w.length > 1 ? ', right button ' + (w[1].k === 'gun' ? 'second gun' : w[1].k === 'missile' ? 'missile' : 'grenade') : '') + '. C or Esc hands back');
  }
  /** hop to the next unit of the same broad kind without leaving first person */
  private cycleFP(dir: number) {
    const cur = this.r.fp; if (!cur) return;
    const us = this.game.units.filter(u => u.team === this.me && !u.dead && u.built && !u.inFactory && u.def.cls === cur.def.cls && u.def.cls !== 'building' || u === cur);
    const i = us.indexOf(cur), n = us[(i + dir + us.length) % us.length];
    if (n && n !== cur) { this.select([n], false); this.r.setFP(n); }
  }
  /** order every selected unit that can to fire on a patch of ground */
  private bombard(x: number, z: number, queue: boolean) {
    const us = this.mine().filter(u => !u.def.kami && u.def.weapons.some(w => (w.tg & 1) && w.k !== 'ram' && !w.bld));
    if (!us.length) { this.toast('Nothing selected can fire on an area'); this.audio.ui('error'); return; }
    const sp = Math.min(18, 4 + us.length * 1.5);
    us.forEach((u, i) => { const a = i * 2.4, r = us.length > 1 ? sp * Math.sqrt((i + 0.5) / us.length) : 0; this.game.give(u, { type: 'bombard', x: x + Math.cos(a) * r, z: z + Math.sin(a) * r }, queue); });
  }
  /** what the pointer is over while a targeting order is armed: the unit that would be hit / guarded / repaired, or the patch of ground */
  private hover(): { u: Unit | null; x: number; z: number; r: number; col: string; dash: boolean } | null {
    const m = this.mode, me = this.me, sel = this.selected;
    if (!this.inside || this.r.fp || this.placing || (this.mobile && !this.tch) || (this.drag && this.drag.on)) return null;
    if (!m) { // nothing armed: with units that can shoot selected, an enemy under the pointer is a target — one click attacks it
      const e = this.armed() ? this.unitAt(this.mx, this.my, o => o.team.ally !== me.ally && !o.def.neutral) : null;
      return e ? { u: e, x: e.x, z: e.z, r: e.def.r, col: '#ff5a40', dash: false } : null;
    }
    if (m === 'move' || m === 'patrol') return null;
    let u: Unit | null = null, col = '#ff5a40', r = 10, dash = false;
    if (m === 'fight') { u = this.unitAt(this.mx, this.my, o => o.team.ally !== me.ally); dash = true; r = 12; }
    else if (m === 'guard') { u = this.unitAt(this.mx, this.my, o => o.team.ally === me.ally && !sel.has(o)); col = '#ffe060'; if (!u) return null; }
    else if (m === 'repair') { u = this.unitAt(this.mx, this.my, o => o.team.ally === me.ally && !sel.has(o) && (!o.built || o.hp < o.def.hp)); col = '#6fe08a'; if (!u) return null; }
    else if (m === 'reclaim') { col = '#c0d0e0'; r = 70; dash = true; }
    else if (m === 'bombard') { r = 8; for (const s of this.mine()) for (const w of s.def.weapons) if ((w.tg & 1) && w.splash) r = Math.max(r, w.splash); r += Math.min(18, 4 + sel.size * 1.5); }
    if (u) return { u, x: u.x, z: u.z, r: u.def.r, col, dash: false };
    const p = this.r.pick(this.mx, this.my); if (!p) return null;
    return { u: null, x: p.x, z: p.z, r, col, dash };
  }
  /**
   * While placing something that can only go in particular places, mark every place it can go — but only in ground you have
   * already scouted: free supply points for a Logistics Hub, your own hubs for a Rail Terminal, buildings that can be
   * requisitioned, bridges that are down.
   */
  private sites(): { x: number; z: number; r: number; label: string }[] {
    const def = this.placing, g = this.game, m = g.map, vis = this.me.vis, out: { x: number; z: number; r: number; label: string }[] = [];
    if (!def) return out;
    const seen = (x: number, z: number) => (vis[m.cellOf(x, z)] & 1) !== 0;
    if (def.extract) { for (const s of m.spots) if (seen(s.x, s.z) && g.canPlace(def, s.cx - 1, s.cz - 1, this.me)) out.push({ x: s.x, z: s.z, r: 10, label: '+' + (s.rich * def.extract).toFixed(1) }); }
    else if (def.reuse) { for (const c of m.civ) if (seen(c.x, c.z) && c.dmg < 2 && !c.owner && def.reuse.includes(c.kind)) out.push({ x: c.x, z: c.z, r: Math.max(c.fw, c.fh) * 4 + 3, label: '' }); }
    else if (def.span) { for (const b of m.bridges) if (b.dead && seen(b.x, b.z)) out.push({ x: b.x, z: b.z, r: 22, label: b.name }); }
    return out;
  }
  private drawSites(ctx: CanvasRenderingContext2D) {
    if (!this.placing || this.r.fp) return;
    const list = this.sites(); if (!list.length) return;
    const r = this.r, p = this.tmp, map = this.game.map, t = performance.now() * 0.004, W = innerWidth, H = innerHeight;
    ctx.save(); ctx.lineWidth = 2.5; ctx.shadowColor = '#5cff9a'; ctx.shadowBlur = 10; ctx.font = '600 12px system-ui, sans-serif'; ctx.textAlign = 'center';
    for (const s of list) {
      r.project(s.x, map.groundY(s.x, s.z) + 0.5, s.z, p); if (!p.ok || p.x < -80 || p.y < -80 || p.x > W + 80 || p.y > H + 80) continue;
      const cx = p.x, cy = p.y, pulse = 0.5 + 0.5 * Math.sin(t + s.x * 0.05), rad = s.r * (1 + 0.1 * pulse);
      ctx.strokeStyle = `rgba(92,255,154,${0.65 + 0.35 * pulse})`; ctx.fillStyle = `rgba(92,255,154,${0.1 + 0.08 * pulse})`;
      ctx.beginPath(); let first = true;
      for (let i = 0; i <= 28; i++) { const a = i / 28 * 6.283, x = s.x + Math.cos(a) * rad, z = s.z + Math.sin(a) * rad; r.project(x, map.groundY(x, z) + 0.5, z, p); if (!p.ok) { first = true; continue; } if (first) { ctx.moveTo(p.x, p.y); first = false; } else ctx.lineTo(p.x, p.y); }
      ctx.fill(); ctx.stroke();
      // a beacon above the spot so it reads from far out and behind trees
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx, cy - 30 - 6 * pulse); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(cx - 6, cy - 34 - 6 * pulse); ctx.lineTo(cx, cy - 26 - 6 * pulse); ctx.lineTo(cx + 6, cy - 34 - 6 * pulse); ctx.stroke();
      if (s.label) { ctx.shadowBlur = 0; ctx.fillStyle = 'rgba(0,0,0,0.65)'; const tw = ctx.measureText(s.label).width; ctx.fillRect(cx - tw / 2 - 5, cy - 56 - 6 * pulse, tw + 10, 17); ctx.fillStyle = '#9dffc0'; ctx.fillText(s.label, cx, cy - 43 - 6 * pulse); ctx.shadowBlur = 10; }
    }
    ctx.restore();
  }
  /** do the selected units include anything of mine that can shoot? */
  private armed() { for (const u of this.selected) if (u.team === this.me && !u.dead && u.def.weapons.length) return true; return false; }
  private hot = false;
  private drawHover(ctx: CanvasRenderingContext2D) {
    const h = this.hover(); this.hot = !!h && !!h.u && !this.mode; if (!h) return;
    const r = this.r, p = this.tmp, map = this.game.map, pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.008);
    ctx.save(); ctx.strokeStyle = h.col; ctx.fillStyle = h.col; ctx.lineJoin = 'round';
    if (h.u) { // a unit: light it up with a filled halo, corner brackets and its name
      const u = h.u, d = u.def, cam = r.camera, f = innerHeight / (2 * Math.tan(cam.fov * Math.PI / 360));
      r.project(u.x, u.y + d.h * 0.45, u.z, p); if (!p.ok) { ctx.restore(); return; }
      const dist = cam.position.distanceTo({ x: u.x, y: u.y, z: u.z } as any), R = Math.max(16, d.r * f / dist * 1.35) + pulse * 3, cx = p.x, cy = p.y, k = R * 0.45;
      ctx.globalAlpha = 0.16 + 0.1 * pulse; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 6.283); ctx.fill();
      ctx.globalAlpha = 1; ctx.lineWidth = 2.5; ctx.shadowColor = h.col; ctx.shadowBlur = 8; ctx.beginPath();
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { ctx.moveTo(cx + sx * R, cy + sy * (R - k)); ctx.lineTo(cx + sx * R, cy + sy * R); ctx.lineTo(cx + sx * (R - k), cy + sy * R); }
      ctx.stroke(); ctx.shadowBlur = 0;
      const label = (d.neutral ? map.bridges[u.cx].name : nm(d, u.team.fac)) + (this.mode === 'fight' ? '  ' + Math.ceil(u.hp / d.hp * 100) + '%' : '');
      ctx.font = '600 12px system-ui, sans-serif'; ctx.textAlign = 'center'; const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(cx - tw / 2 - 6, cy - R - 24, tw + 12, 18); ctx.fillStyle = h.col; ctx.fillText(label, cx, cy - R - 11);
    } else { // open ground: a reticle lying on the terrain, sized to what the order will cover
      const N = 40; ctx.lineWidth = 2; ctx.shadowColor = h.col; ctx.shadowBlur = 6; if (h.dash) ctx.setLineDash([7, 6]);
      const ring = (rad: number) => { ctx.beginPath(); let first = true; for (let i = 0; i <= N; i++) { const a = i / N * 6.283, x = h.x + Math.cos(a) * rad, z = h.z + Math.sin(a) * rad; r.project(x, map.groundY(x, z) + 0.4, z, p); if (!p.ok) { first = true; continue; } if (first) { ctx.moveTo(p.x, p.y); first = false; } else ctx.lineTo(p.x, p.y); } ctx.stroke(); };
      ring(h.r * (1 + 0.04 * pulse));
      ctx.setLineDash([]);
      if (this.mode !== 'reclaim') {
        ctx.globalAlpha = 0.5; ring(h.r * 0.45); ctx.globalAlpha = 1; ctx.beginPath();
        for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const [k0, k1] of [[0.18, 0.4], [0.75, 1.25]]) {
          r.project(h.x + ax * h.r * k0, map.groundY(h.x + ax * h.r * k0, h.z + az * h.r * k0) + 0.4, h.z + az * h.r * k0, p); if (!p.ok) continue; const x0 = p.x, y0 = p.y;
          r.project(h.x + ax * h.r * k1, map.groundY(h.x + ax * h.r * k1, h.z + az * h.r * k1) + 0.4, h.z + az * h.r * k1, p); if (!p.ok) continue; ctx.moveTo(x0, y0); ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
        r.project(h.x, map.groundY(h.x, h.z) + 0.4, h.z, p); if (p.ok) { ctx.beginPath(); ctx.arc(p.x, p.y, 2.5, 0, 6.283); ctx.fill(); }
      }
    }
    ctx.restore();
  }
  private setMode(m: Mode) {
    if (!this.mine().length) return;
    this.placing = null; this.mode = this.mode === m ? null : m; this.panelKey = ''; this.audio.ui('click');
  }

  private groundOrder(x: number, z: number, shift: boolean) {
    const us = this.mine(); if (!us.length) return;
    let any = false;
    for (const u of us) if (u.def.factory) { u.rally = { x, z }; any = true; }
    const mob = us.filter(u => u.def.cls !== 'building');
    if (mob.length) { this.game.moveGroup(mob, x, z, 'move', shift); any = true; }
    if (any) { this.audio.ui('order'); this.pings.push({ x, z, t: 0.6, c: '#60ff90' }); }
  }

  private boxSelect(ax: number, ay: number, bx: number, by: number, add: boolean) {
    const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
    const p = this.tmp, mob: Unit[] = [], bld: Unit[] = [];
    for (const u of this.game.units) {
      if (u.team !== this.me || u.dead || u.inFactory) continue;
      this.r.project(u.x, u.y + u.def.h * 0.3, u.z, p);
      if (p.ok && p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) (u.def.cls === 'building' ? bld : mob).push(u);
    }
    this.select(mob.length ? mob : bld, add);
  }

  // ───────────── touch ─────────────
  // one finger: tap to select or order, drag to pan, long-press then drag to box-select. two fingers: pan, pinch to zoom, twist to rotate.
  private bindTouch(cv: HTMLElement) {
    const PLACE_OFF = 64; // the building ghost sits above the fingertip so you can see it
    const two = (e: TouchEvent) => { const a = e.touches[0], b = e.touches[1]; return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, a: Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX), cx: (a.clientX + b.clientX) / 2, cy: (a.clientY + b.clientY) / 2 }; };
    const panBy = (dx: number, dy: number) => { const c = this.r.cam, k = c.dist * 0.0021, cs = Math.cos(c.yaw), sn = Math.sin(c.yaw); c.x -= (dx * cs + dy * sn) * k; c.z -= (-dx * sn + dy * cs) * k; };
    this.on(cv, 'touchstart', (e: TouchEvent) => {
      e.preventDefault(); this.audio.init(); clearTimeout(this.lpTimer);
      if (e.touches.length >= 2) { this.tch = null; this.drag = null; this.pinch = two(e); return; }
      const t = e.touches[0], x = t.clientX, y = t.clientY;
      this.mx = x; this.my = this.placing ? y - PLACE_OFF : y; this.inside = false;
      this.tch = { x, y, lx: x, ly: y, t: performance.now(), moved: false, box: this.boxMode };
      if (this.tch.box) this.drag = { x, y, on: true };
      else if (!this.placing && !this.mode && !this.r.fp) this.lpTimer = window.setTimeout(() => {
        const tc = this.tch; if (!tc || tc.moved) return;
        tc.box = true; this.drag = { x: tc.x, y: tc.y, on: true }; if (navigator.vibrate) navigator.vibrate(12);
      }, 380);
    }, { passive: false });
    this.on(cv, 'touchmove', (e: TouchEvent) => {
      e.preventDefault();
      if (e.touches.length >= 2 && this.r.fp) { const n = two(e), p = this.pinch || n; this.r.fpLook.fov *= p.d / n.d; this.pinch = n; return; }
      if (e.touches.length >= 2) {
        const n = two(e), p = this.pinch || n, c = this.r.cam;
        c.dist = clamp(c.dist * p.d / n.d, 20, 1500);
        let da = n.a - p.a; if (da > Math.PI) da -= 6.283; if (da < -Math.PI) da += 6.283; c.yaw -= da;
        panBy(n.cx - p.cx, n.cy - p.cy); this.pinch = n; return;
      }
      const tc = this.tch, t = e.touches[0]; if (!tc || !t) return;
      const x = t.clientX, y = t.clientY;
      if (!tc.moved && Math.hypot(x - tc.x, y - tc.y) > 12) { tc.moved = true; if (!tc.box) clearTimeout(this.lpTimer); }
      if (this.r.fp) { if (tc.moved) { const L = this.r.fpLook, k = L.fov / 68 * 0.005; L.yaw -= (x - tc.lx) * k; L.pitch -= (y - tc.ly) * k; } }
      else if (this.placing) { this.mx = x; this.my = y - PLACE_OFF; }
      else if (tc.box) { this.mx = x; this.my = y; }
      else if (tc.moved) panBy(x - tc.lx, y - tc.ly);
      tc.lx = x; tc.ly = y;
    }, { passive: false });
    const end = (e: TouchEvent) => {
      e.preventDefault(); clearTimeout(this.lpTimer);
      if (e.touches.length) { this.pinch = e.touches.length >= 2 ? two(e) : null; this.tch = null; this.drag = null; return; }
      this.pinch = null;
      const tc = this.tch; this.tch = null; if (!tc) return;
      if (this.r.fp) { this.drag = null; return; }
      if (this.placing) {
        if (tc.moved || performance.now() - tc.t > 120) { const c = this.placeCell(this.mx, this.my); if (c) { this.placeStart = c; this.commitPlace({ clientX: this.mx, clientY: this.my, shiftKey: false }); this.placeStart = null; } }
        else { const c = this.placeCell(tc.x, tc.y - 0); if (c) { this.mx = tc.x; this.my = tc.y; this.placeStart = c; this.commitPlace({ clientX: tc.x, clientY: tc.y, shiftKey: false }); this.placeStart = null; } }
        return;
      }
      if (tc.box) { this.drag = null; if (tc.moved) this.boxSelect(tc.x, tc.y, tc.lx, tc.ly, false); this.setBox(false); return; }
      if (!tc.moved) this.tap(tc.x, tc.y);
    };
    this.on(cv, 'touchend', end, { passive: false }); this.on(cv, 'touchcancel', end, { passive: false });
    // on-screen toolbar standing in for the hotkeys
    for (const b of Array.from(document.querySelectorAll('#mtools button')) as HTMLElement[]) this.on(b, 'click', () => {
      const k = b.dataset.k, a = b.dataset.a; this.audio.init();
      if (k) { window.dispatchEvent(new KeyboardEvent('keydown', { key: k })); window.dispatchEvent(new KeyboardEvent('keyup', { key: k })); }
      else if (a === 'army') { this.select(this.game.units.filter(u => u.team === this.me && !u.dead && u.built && u.def.cls !== 'building' && u.def.weapons.length > 0 && !u.def.bp && !u.inFactory), false); this.toast(this.selected.size + ' combat units selected'); }
      else if (a === 'box') this.setBox(!this.boxMode);
      else if (a === 'clear') { this.select([], false); this.setBox(false); }
      b.blur();
    });
  }
  private setBox(on: boolean) { this.boxMode = on; const b = document.querySelector('#mtools [data-a="box"]'); if (b) b.classList.toggle('on', on); if (on) this.toast('Drag a box around your units'); }
  /** a tap does what both mouse buttons do: picks your own units, and otherwise gives the selected ones their order */
  private tap(x: number, y: number) {
    if (this.mode) { this.modeClick({ clientX: x, clientY: y, shiftKey: false }); return; }
    const u = this.unitAt(x, y), now = performance.now(), lt = this.lastTap, mine = this.mine();
    const dbl = !!u && u.team === this.me && lt.u !== null && lt.u.def === u.def && now - lt.t < 380 && Math.hypot(x - lt.x, y - lt.y) < 40;
    this.lastTap = { t: now, x, y, u };
    if (dbl && u) {
      const p = this.tmp, all: Unit[] = [];
      for (const o of this.game.units) if (o.team === this.me && o.def === u.def && !o.dead) { this.r.project(o.x, o.y, o.z, p); if (p.ok && p.x > 0 && p.y > 0 && p.x < innerWidth && p.y < innerHeight) all.push(o); }
      this.select(all, false); return;
    }
    if (u && u.team === this.me) {
      // builders tapping something unfinished or damaged go and work on it; any other tap on your own unit selects it
      if (mine.some(m => m.def.bp && !m.def.factory && m !== u) && !this.selected.has(u) && (!u.built || u.hp < u.def.hp * 0.98) && !u.inFactory) this.rightClick(x, y, false);
      else this.select([u], false);
      return;
    }
    if (mine.length) { this.rightClick(x, y, false); return; }
    this.select(u ? [u] : [], false);
  }
  private longPress(b: HTMLElement) {
    if (!this.mobile) return;
    let tm = 0;
    b.addEventListener('touchstart', () => { tm = window.setTimeout(() => { this.suppress = performance.now() + 700; if (navigator.vibrate) navigator.vibrate(10); b.onmousedown!({ button: 2, shiftKey: false, isTrusted: false, preventDefault() { /* synthetic */ } } as any); }, 480); }, { passive: true });
    const cancel = () => clearTimeout(tm);
    b.addEventListener('touchend', cancel); b.addEventListener('touchmove', cancel); b.addEventListener('touchcancel', cancel);
  }

  private rightClick(sx: number, sy: number, shift: boolean) {
    const us = this.mine(); if (!us.length) return;
    const g = this.game; let hit = this.unitAt(sx, sy);
    if (hit && hit.def.neutral) hit = null; // crossing a bridge is a move order; bringing one down takes an explicit Attack
    if (hit && hit.team.ally !== this.me.ally) {
      for (const u of us) if (u.def.weapons.length) g.give(u, { type: 'attack', target: hit, x: hit.x, z: hit.z }, shift);
      this.audio.ui('order'); this.pings.push({ x: hit.x, z: hit.z, t: 0.6, c: '#ff5040' }); return;
    }
    if (hit && hit.team === this.me) {
      for (const u of us) {
        if (u === hit || u.def.cls === 'building') continue;
        if (u.def.bp && (!hit.built || hit.hp < hit.def.hp) && !hit.inFactory) g.give(u, { type: 'repair', target: hit, x: hit.x, z: hit.z }, shift);
        else g.give(u, { type: 'guard', target: hit, x: hit.x, z: hit.z }, shift);
      }
      this.audio.ui('order'); this.pings.push({ x: hit.x, z: hit.z, t: 0.6, c: '#ffe060' }); return;
    }
    const w = this.wreckAt(sx, sy);
    if (w && us.some(u => u.def.bp && !u.def.factory)) {
      for (const u of us) if (u.def.bp && !u.def.factory) g.give(u, { type: 'reclaim', wreck: w, x: w.x, z: w.z }, shift);
      this.audio.ui('order'); this.pings.push({ x: w.x, z: w.z, t: 0.6, c: '#c0d0e0' }); return;
    }
    const p = this.r.pick(sx, sy); if (p) this.groundOrder(p.x, p.z, shift);
  }

  private modeClick(e: { clientX: number; clientY: number; shiftKey: boolean }) {
    const us = this.mine(), g = this.game, m = this.mode, shift = e.shiftKey;
    const p = this.r.pick(e.clientX, e.clientY);
    if (m === 'bombard') { if (p) { this.bombard(p.x, p.z, shift); this.pings.push({ x: p.x, z: p.z, t: 0.8, c: '#ff5040' }); } }
    else if (m === 'fight' || m === 'patrol' || m === 'move') {
      const hit = m === 'fight' ? this.unitAt(e.clientX, e.clientY, u => u.team.ally !== this.me.ally) : null;
      if (hit) for (const u of us) { if (u.def.weapons.length) g.give(u, { type: 'attack', target: hit, x: hit.x, z: hit.z }, shift); }
      else if (p) g.moveGroup(us, p.x, p.z, m, shift);
      if (p) this.pings.push({ x: p.x, z: p.z, t: 0.6, c: m === 'move' ? '#60ff90' : '#ff9040' });
    } else if (m === 'guard' || m === 'repair') {
      const hit = this.unitAt(e.clientX, e.clientY, u => u.team.ally === this.me.ally);
      if (hit) for (const u of us) if (u !== hit && u.def.cls !== 'building') {
        if (m === 'repair' && u.def.bp) g.give(u, { type: 'repair', target: hit, x: hit.x, z: hit.z }, shift);
        else if (m === 'guard') g.give(u, { type: 'guard', target: hit, x: hit.x, z: hit.z }, shift);
      }
    } else if (m === 'reclaim' && p) {
      // reclaim everything within a radius of the click
      const ws = g.wrecks.filter(w => Math.hypot(w.x - p.x, w.z - p.z) < 70).sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z));
      const bs = us.filter(u => u.def.bp && !u.def.factory);
      bs.forEach((u, bi) => ws.forEach((w, i) => g.give(u, { type: 'reclaim', wreck: ws[(i + bi) % ws.length], x: w.x, z: w.z }, shift || i > 0)));
      if (!ws.length) this.toast('No wreckage there');
    }
    this.audio.ui('order');
    if (!shift) { this.mode = null; this.panelKey = ''; }
  }

  /** placeable, and not on top of something already queued */
  private free(def: UnitDef, cx: number, cz: number): boolean {
    if (!this.game.canPlace(def, cx, cz, this.me)) return false;
    const w = def.cls === 'building' ? def.fw : 3, h = def.cls === 'building' ? def.fh : 3;
    if (def.span) return true;
    if (def.reuse) { for (const u of this.game.units) if (u.team === this.me) for (const o of u.orders) if (o.type === 'build' && !o.target && o.def && o.def.reuse && o.cx === cx && o.cz === cz && o.def !== def) return false; return true; }
    for (const u of this.game.units) {
      if (u.team !== this.me || !u.def.bp) continue;
      for (const o of u.orders) {
        if (o.type !== 'build' || o.target || !o.def) continue;
        if (o.def === def && o.cx === cx && o.cz === cz) continue; // same plan: other builders may join it
        if (o.def.reuse || o.def.span) continue;
        const ow = o.def.cls === 'building' ? o.def.fw : 3, oh = o.def.cls === 'building' ? o.def.fh : 3;
        if (cx < o.cx! + ow && cx + w > o.cx! && cz < o.cz! + oh && cz + h > o.cz!) return false;
      }
    }
    return true;
  }
  private placeCell(sx: number, sy: number): { cx: number; cz: number; ok: boolean } | null {
    const def = this.placing!, p = this.r.pick(sx, sy); if (!p) return null;
    let cx: number, cz: number;
    if (def.span) {
      let bi = -1, bd = 170; this.game.map.bridges.forEach((b, i) => { const d = Math.hypot(b.x - p.x, b.z - p.z); if (b.dead && d < bd) { bd = d; bi = i; } });
      return { cx: bi, cz: 0, ok: bi >= 0 && this.free(def, bi, 0) };
    } else if (def.reuse) {
      const c = this.game.nearestCiv(def, p.x, p.z, 70);
      if (c) { cx = c.cx; cz = c.cz; } else { cx = Math.floor(p.x / CELL); cz = Math.floor(p.z / CELL); }
    } else if (def.extract) {
      const s = this.game.nearestSpot(p.x, p.z, 60);
      if (s) { cx = s.cx - 1; cz = s.cz - 1; } else { cx = Math.round(p.x / CELL - 1); cz = Math.round(p.z / CELL - 1); }
    } else if (def.cls !== 'building') { cx = Math.floor(p.x / CELL) - 1; cz = Math.floor(p.z / CELL) - 1; }
    else { cx = Math.round(p.x / CELL - def.fw / 2); cz = Math.round(p.z / CELL - def.fh / 2); }
    const explored = (this.me.vis[this.game.map.cellOf((cx + 0.5) * CELL, (cz + 0.5) * CELL)] & 1) !== 0;
    return { cx, cz, ok: explored && this.free(def, cx, cz) };
  }
  private rowCells(a: { cx: number; cz: number }, b: { cx: number; cz: number }, def: UnitDef) {
    const out: { cx: number; cz: number }[] = [];
    const dx = b.cx - a.cx, dz = b.cz - a.cz;
    if (def.extract || def.reuse || def.span || def.cls !== 'building' || (Math.abs(dx) < def.fw && Math.abs(dz) < def.fh)) return [b];
    const horiz = Math.abs(dx) >= Math.abs(dz), step = horiz ? def.fw : def.fh, n = Math.floor(Math.abs(horiz ? dx : dz) / step);
    for (let i = 0; i <= Math.min(n, 15); i++) out.push({ cx: a.cx + (horiz ? Math.sign(dx) * i * step : 0), cz: a.cz + (horiz ? 0 : Math.sign(dz) * i * step) });
    return out;
  }
  private commitPlace(e: { clientX: number; clientY: number; shiftKey: boolean }) {
    const def = this.placing!, end = this.placeCell(e.clientX, e.clientY); if (!end) return;
    const cells = this.rowCells(this.placeStart!, end, def).filter(c => this.free(def, c.cx, c.cz));
    const bs = this.mine().filter(u => u.def.builds.includes(def.id) && !u.def.factory);
    if (!cells.length || !bs.length) { this.audio.ui('error'); return; }
    // new buildings join the end of the builders' queue; holding Shift clears what they were doing and starts afresh
    cells.forEach((c, i) => { for (const u of bs) this.game.giveBuild(u, def, c.cx, c.cz, !e.shiftKey || i > 0); });
    this.audio.ui('place');
    // stay in placement: keep clicking to queue as many of this building as you want (right-click, Esc or the icon again to finish)
    const q = bs[0].orders.filter(o => o.type === 'build').length; if (q > 1) this.toast(nm(def, this.me.fac) + ' queued (' + q + ' in the queue)');
  }

  // ───────────── per-frame ─────────────
  update(dt: number, paused: boolean) {
    const c = this.r.cam, k = this.keys;
    // camera keys + edge scroll
    let dx = 0, dz = 0;
    if (k.has('ArrowLeft')) dx -= 1; if (k.has('ArrowRight')) dx += 1; if (k.has('ArrowUp')) dz -= 1; if (k.has('ArrowDown')) dz += 1;
    if (this.inside && !this.pan && !this.mobile && !this.r.fp && document.hasFocus()) {
      if (this.mx <= 2) dx -= 1; else if (this.mx >= innerWidth - 3) dx += 1;
      if (this.my <= 2) dz -= 1; else if (this.my >= innerHeight - 3) dz += 1;
    }
    // direct control: hand the sim what the player is doing this frame
    const cu = this.ctlU;
    if (cu && (cu.dead || this.r.fp !== cu || !cu.ctl)) this.control(false, true);
    else if (cu && cu.ctl) {
      const L = this.r.fpLook, cc = cu.ctl; L.pitch = clamp(L.pitch, -1.1, 0.9);
      cc.fwd = clamp((k.has('w') ? 1 : 0) - (k.has('s') ? 1 : 0) + this.stick.fwd, -1, 1); cc.side = clamp((k.has('d') ? 1 : 0) - (k.has('a') ? 1 : 0) + this.stick.side, -1, 1);
      cc.yaw = L.yaw; cc.pitch = L.pitch; cc.run = k.has('Shift') || this.stick.fwd > 0.92; cc.fire = paused ? 0 : this.fireBits;
      const lk = document.pointerLockElement === $('gl');
      if (this.locked && !lk) this.control(false);                 // Esc out of mouse-look hands the unit back
      this.locked = lk;
    }
    document.body.classList.toggle('fpctl', !!this.ctlU);
    if ((dx || dz) && this.r.fp) { this.r.fpLook.yaw -= dx * dt * 1.4; this.r.fpLook.pitch -= dz * dt * 0.9; }
    else if (dx || dz) {
      const sp = c.dist * 1.25 * dt, cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
      c.x += (dx * cs + dz * sn) * sp; c.z += (-dx * sn + dz * cs) * sp;
    }
    if (!this.r.fp) { if (k.has('z')) c.yaw += dt * 1.4; if (k.has('x')) c.yaw -= dt * 1.4; }
    if (this.fpWas && !this.r.fp) { this.toast('Back to the map'); this.panelKey = ''; }
    this.fpWas = !!this.r.fp; document.body.classList.toggle('fp', this.fpWas);
    if (this.r.fp) { const b = $('fpCtl'), can = Game.canControl(this.r.fp), w = this.r.fp.def.weapons; b.classList.toggle('hidden', !can); b.classList.toggle('on', !!this.ctlU); b.textContent = this.ctlU ? 'Hand back' + (this.mobile ? '' : ' (C)') : 'Take control' + (this.mobile ? '' : ' (C)'); $('fpAlt').classList.toggle('hidden', w.length < 2); $('fpFire').classList.toggle('hidden', !w.length); }
    this.heat *= Math.exp(-dt / 6);
    if (this.audio.music) this.audio.music.intensity = paused ? 0 : 1 - Math.exp(-this.heat / 9);
    // prune selection
    for (const u of this.selected) if (u.dead || !this.r.shown(u)) { this.selected.delete(u); this.panelKey = ''; }
    // placement ghost
    if (this.placing) {
      const pc = this.placeCell(this.mx, this.my), def = this.placing;
      if (pc) {
        let wx = def.cls === 'building' ? (pc.cx + def.fw / 2) * CELL : (pc.cx + 1.5) * CELL, wz = def.cls === 'building' ? (pc.cz + def.fh / 2) * CELL : (pc.cz + 1.5) * CELL, yo = 0;
        const civ = def.reuse ? this.game.civFor(def, pc.cx, pc.cz) : null;
        if (civ) { wx = civ.x; wz = civ.z; yo = civ.h; }
        const sb = def.span ? this.game.map.bridges[pc.cx] : null;
        if (def.span) { const pk = this.r.pick(this.mx, this.my); wx = sb ? sb.x : pk ? pk.x : 0; wz = sb ? sb.z : pk ? pk.z : 0; }
        this.r.setGhost(def, wx, wz, pc.ok, yo, sb ? sb.ang : 0);
      } else this.r.setGhost(null);
    } else this.r.setGhost(null);
    $('gl').style.cursor = this.placing ? 'cell' : this.mode || this.hot ? 'crosshair' : 'default';
    this.drawOverlay(dt);
    this.hudT -= dt; if (this.hudT <= 0) { this.hudT = this.mobile ? 0.3 : 0.2; this.refreshHud(paused); }
    this.mmT -= dt; if (this.mmT <= 0) { this.mmT = this.mobile ? 0.25 : 0.1; this.drawMinimap(); }
  }

  private drawOverlay(dt: number) {
    const ctx = this.ctx, g = this.game, me = this.me, r = this.r, p = this.tmp, map = g.map;
    ctx.clearRect(0, 0, this.ov.width, this.ov.height);
    const far = r.cam.dist > 520 && !r.fp, W = innerWidth, Hh = innerHeight;
    if (r.fp) { // sight reticle and a status line for whoever we are riding with
      const u = r.fp, d = u.def, cx = W / 2, cy = Hh / 2, t = u.wt[0] || u.forced;
      ctx.strokeStyle = t ? 'rgba(255,120,90,0.9)' : 'rgba(235,240,230,0.75)'; ctx.lineWidth = 1.5; ctx.beginPath();
      for (const [ax, ay] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { ctx.moveTo(cx + ax * 7, cy + ay * 7); ctx.lineTo(cx + ax * 18, cy + ay * 18); }
      ctx.stroke(); ctx.fillStyle = ctx.strokeStyle; ctx.fillRect(cx - 1, cy - 1, 2, 2);
      const o = u.orders[0], f = clamp(u.hp / d.hp, 0, 1), bw = 220, bx = cx - bw / 2, by = Hh - (this.mobile ? 56 : 74);
      ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(bx - 10, by - 26, bw + 20, 50);
      ctx.fillStyle = '#f0f0ea'; ctx.font = '600 13px system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(nm(d, u.team.fac), cx, by - 9);
      ctx.fillStyle = 'rgba(255,255,255,0.15)'; ctx.fillRect(bx, by, bw, 5); ctx.fillStyle = f > 0.6 ? '#4fd66a' : f > 0.3 ? '#f0c030' : '#f04a30'; ctx.fillRect(bx, by, bw * f, 5);
      ctx.fillStyle = '#b9c0b4'; ctx.font = '11px system-ui, sans-serif';
      if (u.ctl) { // weapon readiness, and for a vehicle where the gun is actually pointing while the turret catches up
        const ws = d.weapons, off = angDiff(r.fpLook.yaw, u.turret), hf = Math.tan(r.fpLook.fov * Math.PI / 360) * W / Hh;
        if (!d.inf && Math.abs(off) < 1.2) { const gx = cx - Math.tan(off) / hf * W / 2; ctx.strokeStyle = Math.abs(off) < 0.03 ? 'rgba(120,255,140,0.9)' : 'rgba(255,200,90,0.9)'; ctx.beginPath(); ctx.arc(gx, cy, 11, 0, 6.283); ctx.stroke(); }
        ws.slice(0, 2).forEach((w, i) => { const rdy = 1 - clamp(u.cd[i] / w.reload, 0, 1), x0 = cx - 60 + i * 64; ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(x0, cy + 34, 56, 4); ctx.fillStyle = rdy >= 1 ? '#8ee08a' : '#e0a040'; ctx.fillRect(x0, cy + 34, 56 * rdy, 4); });
        ctx.fillStyle = '#b9c0b4'; ctx.font = '11px system-ui, sans-serif';
        ctx.fillText('YOU HAVE CONTROL' + (this.mobile ? '' : ' · C hands back') + (this.game.freezing(u) ? ' · freezing' : ''), cx, by + 19);
      } else
      ctx.fillText((t ? 'Engaging ' + nm(t.def, t.team.fac) : o ? o.type.charAt(0).toUpperCase() + o.type.slice(1) + (o.def ? ' ' + nm(o.def, u.team.fac) : '') : 'Holding') + (this.game.freezing(u) ? ' · freezing' : ''), cx, by + 19);
      ctx.textAlign = 'left';
    }
    const shift = this.keys.has('Shift');
    for (const u of g.units) {
      if (u.dead) continue;
      const shown = r.shown(u);
      if (!shown) {
        // radar blip
        if (u.def.cls !== 'building' && (me.vis[map.cellOf(u.x, u.z)] & 4)) {
          r.project(u.x, u.y, u.z, p); if (!p.ok || p.x < 0 || p.y < 0 || p.x > W || p.y > Hh) continue;
          ctx.fillStyle = 'rgba(255,90,70,0.8)'; ctx.beginPath(); ctx.moveTo(p.x, p.y - 4); ctx.lineTo(p.x + 4, p.y); ctx.lineTo(p.x, p.y + 4); ctx.lineTo(p.x - 4, p.y); ctx.fill();
        }
        continue;
      }
      const d = u.def, sel = this.selected.has(u);
      if (far && !u.inFactory) {
        r.project(u.x, u.y, u.z, p); if (!p.ok || p.x < -10 || p.y < -10 || p.x > W + 10 || p.y > Hh + 10) continue;
        const s = d.commander ? 7 : d.cls === 'building' ? (d.factory ? 6 : 4) : d.tier > 1 ? 5.5 : 4;
        ctx.fillStyle = hex(TEAM_COLORS[u.team.id]); ctx.strokeStyle = sel ? '#fff' : 'rgba(0,0,0,0.8)'; ctx.lineWidth = sel ? 2 : 1;
        ctx.beginPath();
        if (d.cls === 'building') ctx.rect(p.x - s, p.y - s, s * 2, s * 2);
        else if (d.cls === 'air') { ctx.moveTo(p.x, p.y - s - 1); ctx.lineTo(p.x + s + 1, p.y + s); ctx.lineTo(p.x - s - 1, p.y + s); ctx.closePath(); }
        else if (d.commander) ctx.arc(p.x, p.y, s, 0, 6.283);
        else { ctx.moveTo(p.x, p.y - s - 1); ctx.lineTo(p.x + s + 1, p.y); ctx.lineTo(p.x, p.y + s + 1); ctx.lineTo(p.x - s - 1, p.y); ctx.closePath(); }
        ctx.fill(); ctx.stroke();
        if (d.commander) { ctx.fillStyle = '#fff'; ctx.fillRect(p.x - 1.5, p.y - 1.5, 3, 3); }
      }
      if (u.team === me && d.cls === 'ground' && !u.sup && g.snow > 0.3 && !u.inFactory) { // out of supply in winter
        r.project(u.x, u.y + d.h + 4, u.z, p);
        if (p.ok) { ctx.strokeStyle = '#9fd4ff'; ctx.lineWidth = 1.5; ctx.beginPath(); for (let k = 0; k < 3; k++) { const a = k * 1.047; ctx.moveTo(p.x - Math.cos(a) * 5, p.y - 9 - Math.sin(a) * 5); ctx.lineTo(p.x + Math.cos(a) * 5, p.y - 9 + Math.sin(a) * 5); } ctx.stroke(); }
      }
      if (sel || u.hp < d.hp - 1 || !u.built) {
        if (!u.built && u.inFactory && !sel && far) continue;
        r.project(u.x, u.y + d.h + 3, u.z, p); if (!p.ok || p.x < 0 || p.y < 0 || p.x > W || p.y > Hh) continue;
        const w = clamp(d.r * 900 / r.cam.dist, 16, 70), x = p.x - w / 2, y = p.y - 4;
        ctx.fillStyle = 'rgba(0,0,0,0.65)'; ctx.fillRect(x - 1, y - 1, w + 2, u.built ? 5 : 9);
        const f = clamp(u.hp / d.hp, 0, 1);
        ctx.fillStyle = f > 0.6 ? '#4fd66a' : f > 0.3 ? '#f0c030' : '#f04a30'; ctx.fillRect(x, y, w * f, 3);
        if (!u.built) { ctx.fillStyle = '#40d0ff'; ctx.fillRect(x, y + 4, w * u.progress, 3); }
      }
      if (sel && u.team === me) {
        if (shift && u.orders.length && this.selected.size <= 40) {
          ctx.strokeStyle = 'rgba(120,255,160,0.6)'; ctx.lineWidth = 1.5; ctx.beginPath();
          r.project(u.x, u.y, u.z, p); ctx.moveTo(p.x, p.y);
          for (const o of u.orders) {
            const ox = o.target && !o.target.dead ? o.target.x : o.x, oz = o.target && !o.target.dead ? o.target.z : o.z;
            r.project(ox, map.groundY(ox, oz), oz, p); if (!p.ok) break; ctx.lineTo(p.x, p.y);
            ctx.rect(p.x - 3, p.y - 3, 6, 6); ctx.moveTo(p.x, p.y);
          }
          ctx.stroke();
        }
        if (d.factory && u.rally) {
          r.project(u.rally.x, map.groundY(u.rally.x, u.rally.z), u.rally.z, p);
          if (p.ok) { ctx.strokeStyle = '#ffe060'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x, p.y - 18); ctx.stroke(); ctx.fillStyle = '#ffe060'; ctx.beginPath(); ctx.moveTo(p.x, p.y - 18); ctx.lineTo(p.x + 10, p.y - 14); ctx.lineTo(p.x, p.y - 10); ctx.fill(); }
        }
      }
    }
    // supply reach of every base (V toggles; always shown in winter while troops are selected)
    if (this.showSupply || (g.snow > 0.3 && this.selected.size > 0)) {
      ctx.strokeStyle = 'rgba(150,210,255,0.35)'; ctx.lineWidth = 1.5; ctx.setLineDash([6, 6]);
      for (const u of g.units) {
        if (u.team !== me || u.dead || !u.built || !(u.def.cls === 'building' || u.def.commander)) continue;
        if (Math.hypot(u.x - r.cam.x, u.z - r.cam.z) > r.cam.dist * 2.2 + SUPPLY_R) continue;
        ctx.beginPath(); let first = true;
        for (let k = 0; k <= 32; k++) { const a = k / 32 * 6.283, x = u.x + Math.cos(a) * SUPPLY_R, z = u.z + Math.sin(a) * SUPPLY_R; r.project(x, map.groundY(x, z), z, p); if (!p.ok) { first = true; continue; } if (first) { ctx.moveTo(p.x, p.y); first = false; } else ctx.lineTo(p.x, p.y); }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    // pings
    for (let i = this.pings.length - 1; i >= 0; i--) {
      const pg = this.pings[i]; pg.t -= dt; if (pg.t <= 0) { this.pings.splice(i, 1); continue; }
      r.project(pg.x, map.groundY(pg.x, pg.z), pg.z, p); if (!p.ok) continue;
      const k = (pg.t * 2) % 1; ctx.strokeStyle = pg.c; ctx.globalAlpha = Math.min(1, pg.t * 2); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.ellipse(p.x, p.y, 6 + (1 - k) * 16, (6 + (1 - k) * 16) * 0.6, 0, 0, 6.283); ctx.stroke(); ctx.globalAlpha = 1;
    }
    // drag line preview for placement
    if (this.placing && this.placeStart) {
      const end = this.placeCell(this.mx, this.my);
      if (end) for (const c of this.rowCells(this.placeStart, end, this.placing)) {
        const def = this.placing; if (def.span || def.reuse) continue;
        const wx = (c.cx + def.fw / 2) * CELL, wz = (c.cz + def.fh / 2) * CELL;
        r.project(wx, map.groundY(wx, wz) + 1, wz, p);
        if (p.ok) { ctx.fillStyle = this.free(def, c.cx, c.cz) ? 'rgba(80,255,140,0.8)' : 'rgba(255,70,50,0.8)'; ctx.fillRect(p.x - 5, p.y - 5, 10, 10); }
      }
    }
    if (r.flir && r.composer) { // drone-feed reticle and telemetry
      const cx = W / 2, cy = Hh / 2; ctx.strokeStyle = 'rgba(235,245,235,0.85)'; ctx.fillStyle = 'rgba(235,245,235,0.85)'; ctx.lineWidth = 1.5; ctx.beginPath();
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { ctx.moveTo(cx + dx * 14, cy + dy * 14); ctx.lineTo(cx + dx * 60, cy + dy * 60); }
      for (const [sx, sy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) { const bx = cx + sx * (W / 2 - 70), by = cy + sy * (Hh / 2 - 110); ctx.moveTo(bx, by - sy * 30); ctx.lineTo(bx, by); ctx.lineTo(bx - sx * 30, by); }
      ctx.stroke(); ctx.font = '12px ui-monospace, Menlo, monospace';
      const c = r.cam; ctx.fillText(`WHOT  FOV ${(c.dist / 12).toFixed(0)}  ALT ${(c.dist * Math.sin(c.pitch) * 3).toFixed(0)} m  HDG ${(((-c.yaw * 57.3) % 360 + 360) % 360).toFixed(0).padStart(3, '0')}`, 80, 96);
      ctx.fillText(`50.${(4500 - c.z * 0.4).toFixed(0)}N 030.${(5200 + c.x * 0.4).toFixed(0)}E   ${g.date.toISOString().slice(0, 10)}  REC ●`, 80, 114);
    }
    this.drawSites(ctx);
    this.drawHover(ctx);
    const d = this.drag;
    if (d && d.on) {
      ctx.strokeStyle = '#60ff90'; ctx.fillStyle = 'rgba(96,255,144,0.1)'; ctx.lineWidth = 1;
      ctx.fillRect(d.x, d.y, this.mx - d.x, this.my - d.y); ctx.strokeRect(d.x + 0.5, d.y + 0.5, this.mx - d.x, this.my - d.y);
    }
  }

  private setRes(id: string, val: number, cap: number, inc: number, use: number, stall: boolean) {
    const el = $(id);
    (el.querySelector('.val') as HTMLElement).textContent = Math.floor(val) + ' / ' + Math.floor(cap);
    (el.querySelector('.bar i') as HTMLElement).style.width = clamp(val / Math.max(1, cap) * 100, 0, 100) + '%';
    (el.querySelector('.inc') as HTMLElement).textContent = '+' + (inc < 100 ? inc.toFixed(1) : inc.toFixed(0));
    (el.querySelector('.use') as HTMLElement).textContent = '−' + (use < 100 ? use.toFixed(1) : use.toFixed(0));
    el.classList.toggle('stall', stall);
  }

  private refreshHud(paused: boolean) {
    const me = this.me, g = this.game;
    this.setRes('resM', me.metal, me.stM, me.incM, me.useM, me.metal < 5 && me.useM > me.incM * 0.9 && me.stall < 0.9);
    this.setRes('resE', me.energy, me.stE, me.incE, me.useE, me.lowPower || (me.energy < 20 && me.stall < 0.9));
    $('clock').textContent = g.date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) + ' · ' + fmtTime(g.tick / TICK) + (paused ? '  ❚❚' : '');
    const se = $('season'); se.textContent = g.season + (g.snow > 0.3 ? ' ❄' : g.mud > 0.3 ? ' · mud' : ''); se.className = g.snow > 0.3 ? 'cold' : g.mud > 0.3 ? 'mud' : '';
    se.title = g.snow > 0.3 ? 'Deep snow: troops out of reach of a base freeze, vehicles crawl. Roads stay open.' : g.mud > 0.3 ? 'Mud season: everything off-road is slow, wheeled vehicles worst.' : 'Good going.';
    const cv = $('civ'); cv.textContent = 'Civilians ' + g.civAlive + '/' + g.civTotal + (me.condemn ? ' · sanctions −' + Math.round(Math.min(0.4, me.condemn * 0.015) * 100) + '%' : me.fac === 0 ? ' · aid +' + me.aid.toFixed(1) : '');
    cv.className = me.condemn ? 'bad' : '';
    $('wind').textContent = 'Wind ' + Math.round(g.wind * 100) + '%' + (me.sat ? ' · SAT' + (me.sat & 2 ? '+GPS' : '') : '');
    $('modeHint').textContent = this.placing && this.mobile ? (this.placing.span ? 'Tap a destroyed bridge: ' : this.placing.reuse ? 'Tap a building to requisition: ' : 'Drag to position, release to queue (tap the icon again when done): ') + nm(this.placing, me.fac) : this.placing ? (this.placing.span ? 'Click a destroyed bridge to lay a ' : this.placing.reuse ? 'Requisition a building for ' : 'Place ') + nm(this.placing, me.fac) + ' — click to queue, as many as you like · Shift: build now instead · drag: row · right-click or Esc: done'
      : this.mode ? ({ fight: 'Attack', patrol: 'Patrol', guard: 'Guard', repair: 'Repair', reclaim: 'Salvage area', move: 'Move', bombard: 'Fire at area' } as any)[this.mode] + (this.mobile ? ' — tap target' : ' — click target') : '';
    this.refreshPanel();
    this.refreshRoster();
  }

  /** the roster down the side of the screen: one tile per kind of unit you have, with how many. Click to select them all. */
  private rosterKey = '';
  private refreshRoster() {
    const box = $('roster'), me = this.me, by = new Map<UnitDef, number>(), sel = new Set<UnitDef>();
    let army = 0;
    for (const u of this.game.units) {
      if (u.team !== me || u.dead || !u.built || u.inFactory || u.def.cls === 'building' || u.def.id === 'cruise' || u.def.id === 'hyper') continue;
      by.set(u.def, (by.get(u.def) || 0) + 1); if (u.def.weapons.length && !u.def.bp) army++;
    }
    for (const u of this.selected) if (u.team === me) sel.add(u.def);
    // soldiers first, then vehicles, then aircraft; within each, in the order they appear in the build menus
    const rank = (d: UnitDef) => (d.commander ? 0 : d.inf ? 1 : d.cls === 'ground' ? 2 : 3) * 1000 + Object.keys(DEFS).indexOf(d.id);
    const defs = [...by.keys()].sort((a, b) => rank(a) - rank(b));
    const key = defs.map(d => d.id).join(',');
    if (key !== this.rosterKey) {
      this.rosterKey = key; box.innerHTML = '';
      const tile = (id: string, img: string, title: string, fn: (add: boolean) => void) => {
        const b = document.createElement('div'); b.className = 'rtile'; b.dataset.id = id; b.title = title;
        b.innerHTML = (img ? `<img src="${img}" draggable="false">` : '<span class="rall">ALL</span>') + '<span class="rn"></span>';
        b.onmousedown = e => { e.preventDefault(); e.stopPropagation(); this.audio.init(); fn(e.shiftKey); this.audio.ui('click'); };
        box.appendChild(b);
      };
      if (defs.length) tile('*', '', 'Every combat unit', add => this.select(this.game.units.filter(u => u.team === me && !u.dead && u.built && !u.inFactory && u.def.cls !== 'building' && u.def.weapons.length > 0 && !u.def.bp && !u.def.kami), add));
      for (const d of defs) tile(d.id, this.icons[d.id] || '', nm(d, me.fac), add => {
        const us = this.game.units.filter(u => u.team === me && u.def === d && !u.dead && u.built && !u.inFactory);
        // a second click on a type that is already the whole selection jumps the camera to them
        if (!add && us.length && this.selected.size === us.length && us.every(u => this.selected.has(u))) { let x = 0, z = 0; for (const u of us) { x += u.x; z += u.z; } this.r.cam.x = x / us.length; this.r.cam.z = z / us.length; }
        this.select(us, add);
      });
    }
    for (const el of Array.from(box.children) as HTMLElement[]) {
      const id = el.dataset.id!, d = DEFS[id], n = id === '*' ? army : by.get(d) || 0;
      (el.querySelector('.rn') as HTMLElement).textContent = '' + n;
      el.classList.toggle('on', id !== '*' && sel.has(d));
    }
  }

  private refreshPanel() {
    const sel = [...this.selected], mine = sel.filter(u => u.team === this.me);
    const builder = mine.find(u => u.def.builds.length && u.built) || null, fac = this.me.fac, g = this.game;
    const lab = builder ? null : mine.find(u => u.def.lab && u.built) || null;
    const key = this.me.tech.size + '|' + sel.map(u => u.id).join(',') + '|' + (this.placing?.id || '') + '|' + this.mode + '|' + (builder?.repeat ? 1 : 0) + '|' + mine.every(u => u.built);
    const info = $('info'), grid = $('buildgrid'), orders = $('orders'), cmd = $('cmd');
    if (key !== this.panelKey) {
      this.panelKey = key;
      grid.innerHTML = ''; orders.innerHTML = '';
      cmd.classList.toggle('empty', !mine.length);
      if (mine.length) {
        const mob = mine.some(u => u.def.cls !== 'building'), hasBp = mine.some(u => u.def.bp && !u.def.factory);
        const ob = (label: string, key: string, on: boolean, fn: () => void) => {
          const b = document.createElement('button'); b.innerHTML = label.replace(key, '<u>' + key + '</u>'); if (on) b.className = 'on';
          b.onclick = () => { fn(); (b as HTMLElement).blur(); }; orders.appendChild(b);
        };
        if (mob) {
          ob('Move', 'M', this.mode === 'move', () => this.setMode('move')); ob('Attack', 'A', this.mode === 'fight', () => this.setMode('fight'));
          ob('Patrol', 'P', this.mode === 'patrol', () => this.setMode('patrol')); ob('Guard', 'G', this.mode === 'guard', () => this.setMode('guard'));
          if (mine.some(u => !u.def.kami && u.def.weapons.some(w => (w.tg & 1) && w.k !== 'ram' && !w.bld))) ob('Bombard', 'B', this.mode === 'bombard', () => this.setMode('bombard'));
          if (hasBp) { ob('Repair', 'R', this.mode === 'repair', () => this.setMode('repair')); ob('SalvagE', 'E', this.mode === 'reclaim', () => this.setMode('reclaim')); }
        }
        if (mine.length === 1 && mine[0].built && !mine[0].inFactory) ob('First person', 'F', !!this.r.fp, () => this.toggleFP());
        ob('Stop', 'S', false, () => { for (const u of this.mine()) { this.game.clearOrders(u); if (u.def.factory) u.queue.length = 0; } });
        if (builder && builder.def.factory) ob('Repeat: ' + (builder.repeat ? 'ON' : 'off'), 'R', builder.repeat, () => { const v = !builder.repeat; for (const u of this.mine()) if (u.def.factory) u.repeat = v; this.panelKey = ''; });
        if (builder) for (const id of builder.def.builds) {
          if (DEFS[id].fac >= 0 && DEFS[id].fac !== fac) continue;
          const def = DEFS[id], b = document.createElement('div'), locked = !g.unlocked(this.me, def);
          b.className = 'bbtn' + (this.placing === def ? ' sel' : '') + (locked ? ' locked' : ''); b.dataset.id = id;
          b.innerHTML = `<img src="${this.icons[id] || ''}" draggable="false"><span class="cnt"></span>${locked ? '<span class="lock">🔒</span>' : def.reuse ? '<span class="t2">REQ</span>' : def.tier > 1 ? '<span class="t2">T' + def.tier + '</span>' : ''}<span class="lbl">${nm(def, fac)}</span>`;
          b.onmousedown = e => {
            e.preventDefault(); if (e.isTrusted && performance.now() < this.suppress) return; this.audio.init();
            if (locked) { this.audio.ui('error'); this.toast('Requires research: ' + TECHS[def.req].name, 'bad'); return; }
            if (builder.def.factory) {
              const facs = this.mine().filter(u => u.def === builder.def);
              for (const f of facs) {
                if (e.button === 2) { const i = f.queue.lastIndexOf(def); if (i > 0 || (i === 0 && !f.buildee)) f.queue.splice(i, 1); else if (i === 0 && f.buildee) { this.game.kill(f.buildee, null, true); f.buildee = null; f.queue.shift(); } }
                else for (let i = 0; i < (e.shiftKey ? 5 : 1); i++) f.queue.push(def);
              }
              this.audio.ui('click');
            } else if (e.button === 0) { this.mode = null; this.placing = this.placing === def ? null : def; this.panelKey = ''; this.audio.ui('click'); }
          };
          b.oncontextmenu = e => e.preventDefault();
          b.onmouseenter = () => this.showTip(def, b); b.onmouseleave = () => $('tooltip').classList.add('hidden');
          grid.appendChild(b); this.longPress(b);
        }
        if (lab) for (const t of TECH_LIST) {
          if (t.at !== lab.def.lab || t.fac !== undefined && t.fac !== fac) continue;
          const b = document.createElement('div'), done = this.me.tech.has(t.id), can = g.canResearch(this.me, t);
          b.className = 'bbtn tech' + (done ? ' done' : can ? '' : ' locked'); b.dataset.tech = t.id;
          b.innerHTML = `<span class="tn">${t.name}</span><span class="cnt"></span>${done ? '<span class="lock">✓</span>' : can ? '' : '<span class="lock">🔒</span>'}`;
          b.onmousedown = e => {
            e.preventDefault(); if (e.isTrusted && performance.now() < this.suppress) return; this.audio.init();
            if (e.button === 2) { for (const l of this.mine()) { const i = l.resQ.indexOf(t); if (i >= 0) { l.resQ.splice(i, 1); if (i === 0) l.resP = 0; } } this.audio.ui('click'); return; }
            if (done || !can || g.researching(this.me, t)) { this.audio.ui('error'); if (!done && !can) this.toast('Requires: ' + t.req.filter(r => !this.me.tech.has(r)).map(r => TECHS[r].name).join(', '), 'bad'); return; }
            lab.resQ.push(t); this.audio.ui('click');
          };
          b.oncontextmenu = e => e.preventDefault();
          b.onmouseenter = () => this.showTechTip(t, b); b.onmouseleave = () => $('tooltip').classList.add('hidden');
          grid.appendChild(b); this.longPress(b);
        }
      }
      $('tooltip').classList.add('hidden');
    }
    // live parts
    if (builder && builder.def.factory) {
      const counts: Record<string, number> = {}; for (const d of builder.queue) counts[d.id] = (counts[d.id] || 0) + 1;
      for (const el of Array.from(grid.children) as HTMLElement[]) (el.querySelector('.cnt') as HTMLElement).textContent = counts[el.dataset.id!] ? '' + counts[el.dataset.id!] : '';
    }
    if (lab) for (const el of Array.from(grid.children) as HTMLElement[]) {
      const t = TECHS[el.dataset.tech!]; let txt = '';
      for (const l of g.units) if (l.team === this.me && !l.dead) { const i = l.resQ.indexOf(t); if (i === 0) txt = Math.floor(l.resP * 100) + '%'; else if (i > 0) txt = 'queued'; }
      (el.querySelector('.cnt') as HTMLElement).textContent = txt; el.classList.toggle('sel', !!txt);
    }
    else for (const el of Array.from(grid.children) as HTMLElement[]) { const d = DEFS[el.dataset.id!]; el.classList.toggle('poor', this.me.metal < d.m * 0.1 && this.me.incM < 1); }
    // info
    if (!sel.length) { if (info.innerHTML) info.innerHTML = ''; return; }
    if (sel.length === 1) {
      const u = sel[0], d = u.def, w = d.weapons[0];
      let st = '';
      if (u.team !== this.me) st += d.neutral ? '<span><b>To bring it down: Attack (A), then pick the bridge</b></span>' : `<span>Owner <b style="color:${hex(TEAM_COLORS[u.team.id])}">enemy</b></span>`;
      if (!u.built) st += `<span>Building <b>${Math.floor(u.progress * 100)}%</b></span>`;
      if (w) st += `<span>Damage <b>${Math.round(d.weapons.reduce((a, x) => a + x.dmg * (x.burst || 1) / x.reload, 0))}/s</b></span><span>Range <b>${w.range}</b></span>`;
      if (d.speed) st += `<span>Speed <b>${d.speed}</b></span>`;
      if (d.bp) st += `<span>Build power <b>${d.bp}</b></span>`;
      if (d.mkE) st += `<span>Power <b>+${d.mkE}</b></span>`;
      if (d.wind) st += `<span>Power <b>+${(d.wind * this.game.wind).toFixed(1)}</b></span>`;
      if (d.extract && u.spot) st += `<span>Supplies <b>+${(u.spot.rich * d.extract).toFixed(1)}</b></span>`;
      if (d.conv) st += `<span>Converts <b>${d.conv} power → 1 supply</b></span>`;
      if (d.jam) st += `<span>Jamming radius <b>${d.jam}</b></span>`;
      if (d.heal) st += `<span>Repairs within <b>${d.heal}</b></span>` + (u.nanoTick >= this.game.tick - 2 && u.nano && (u.nano as any).def ? `<span>Working on <b>${nm((u.nano as Unit).def, fac)}</b></span>` : '');
      if (d.kami) st += `<span>Warhead <b>${d.kami.d}</b></span>`;
      if (u.team === this.me && d.lab) st += u.resQ.length ? `<span>${d.lab === 'pad' ? 'Countdown' : 'Researching'} <b>${u.resQ[0].name} ${Math.floor(u.resP * 100)}%</b></span>` : '<span><b>Idle — choose a programme</b></span>';
      if (u.team === this.me && d.cls === 'ground') { const mob = this.game.mobility(u); if (this.game.freezing(u)) st += '<span style="color:#9fd4ff"><b>Out of supply — freezing</b></span>'; else if (mob < 0.95) st += `<span>Going <b>${Math.round(mob * 100)}%</b></span>`; }
      if (u.team === this.me && d.factory) st += `<span>Queue <b>${u.queue.length}</b></span>` + (u.buildee ? `<span>Now <b>${u.buildee.def.name} ${Math.floor(u.buildee.progress * 100)}%</b></span>` : '');
      if (u.team === this.me && u.orders.length) st += `<span>Order <b>${u.orders[0].type}${u.orders[0].def ? ' ' + nm(u.orders[0].def, fac) : ''}${u.orders.length > 1 ? ' +' + (u.orders.length - 1) : ''}</b></span>`;
      info.innerHTML = `<div class="nm">${d.neutral ? this.game.map.bridges[u.cx].name : nm(d, u.team.fac)}</div><div class="ds">${d.desc}</div><div class="hp"><i style="width:${clamp(u.hp / d.hp * 100, 0, 100)}%"></i></div><div class="st"><span>HP <b>${Math.ceil(u.hp)} / ${d.hp}</b></span>${st}</div>`;
    } else {
      const by = new Map<UnitDef, number>(); for (const u of sel) by.set(u.def, (by.get(u.def) || 0) + 1);
      let h = `<div class="nm">${sel.length} units</div><div class="chips">`;
      for (const [d, n] of by) h += `<span class="chip" data-id="${d.id}"><img src="${this.icons[d.id] || ''}">${n}× ${nm(d, fac)}</span>`;
      info.innerHTML = h + '</div>';
      for (const c of Array.from(info.querySelectorAll('.chip')) as HTMLElement[]) c.onclick = () => this.select(sel.filter(u => u.def.id === c.dataset.id), false);
    }
  }

  private showTip(def: UnitDef, el: HTMLElement) {
    const t = $('tooltip'), w = def.weapons[0];
    t.innerHTML = `<b>${nm(def, this.me.fac)}</b><div class="d">${def.desc}</div><div class="c">Supplies ${def.m} · Power ${def.e}</div>` +
      `<div class="d">HP ${def.hp}${w && w.k !== 'ram' ? ' · ' + Math.round(def.weapons.reduce((a, x) => a + x.dmg * (x.burst || 1) / x.reload, 0)) + ' dmg/s · range ' + w.range : ''}${def.speed ? ' · speed ' + def.speed : ''}</div>` +
      (def.req && !this.me.tech.has(def.req) ? `<div class="c" style="color:#ff8a70">Requires research: ${TECHS[def.req].name}</div>` : '');
    this.placeTip(el);
  }
  private showTechTip(td: TechDef, el: HTMLElement) {
    const need = td.req.filter(r => !this.me.tech.has(r)).map(r => TECHS[r].name);
    $('tooltip').innerHTML = `<b>${td.name}</b><div class="d">${td.desc}</div><div class="c">Supplies ${td.m} · Power ${td.e}</div>` +
      (need.length ? `<div class="c" style="color:#ff8a70">Requires: ${need.join(', ')}</div>` : '') + '<div class="d">Left-click to start · right-click to cancel</div>';
    this.placeTip(el);
  }
  private placeTip(el: HTMLElement) {
    const t = $('tooltip');
    t.classList.remove('hidden');
    if (this.mobile) { clearTimeout(this.tipT); this.tipT = window.setTimeout(() => t.classList.add('hidden'), 2800); }
    const b = el.getBoundingClientRect(), tb = t.getBoundingClientRect();
    t.style.left = clamp(b.left + b.width / 2 - tb.width / 2, 4, innerWidth - tb.width - 4) + 'px'; t.style.top = (b.top - tb.height - 6) + 'px';
  }

  // ───────────── minimap ─────────────
  private drawMinimapBase() {
    const m = this.game.map, n = m.n, ctx = this.mmBase.getContext('2d')!, img = ctx.createImageData(n, n), b = m.biome;
    const rgb = (c: number) => [(c >> 16) & 255, (c >> 8) & 255, c & 255];
    const lo = rgb(b.low), mi = rgb(b.mid), hi = rgb(b.high), wa = rgb(b.waterCol);
    for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
      const h = m.heights[(z * 2 + 1) * m.hn + x * 2 + 1], hl = m.heights[(z * 2 + 1) * m.hn + x * 2], hu = m.heights[(z * 2) * m.hn + x * 2 + 1];
      const t = clamp((h - 12) / 16, 0, 1), k = z * n + x; let c: number[];
      if (h < m.waterY) c = wa.map(v => v * 1.5);
      else {
        c = t < 0.5 ? lo.map((v, i) => v + (mi[i] - v) * t * 2) : mi.map((v, i) => v + (hi[i] - v) * (t - 0.5) * 2);
        const f = m.forest[k]; c = c.map((v, i) => v * (1 - f * 0.5) + [30, 52, 30][i] * f * 0.5);
        const u = m.urban[k] * 0.6; c = c.map(v => v * (1 - u) + 112 * u);
        if (m.road[k]) c = [70, 72, 76];
        if (m.civAt[k]) c = [44, 44, 46];
      }
      const sh = clamp(1 + (h - hl + h - hu) * 0.06, 0.6, 1.4), i = k * 4;
      img.data[i] = c[0] * sh; img.data[i + 1] = c[1] * sh; img.data[i + 2] = c[2] * sh; img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }
  private drawMinimap() {
    const g = this.game, m = g.map, n = m.n, ctx = this.mctx, W = this.mm.width, k = W / m.size, me = this.me;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.mmBase, 0, 0, W, W);
    if (g.snow > 0.02) { ctx.fillStyle = `rgba(225,232,240,${g.snow * 0.5})`; ctx.fillRect(0, 0, W, W); } else if (g.mud > 0.02) { ctx.fillStyle = `rgba(60,44,26,${g.mud * 0.3})`; ctx.fillRect(0, 0, W, W); }
    ctx.fillStyle = '#1a1a1c'; for (const c of m.civ) if (c.state && (me.vis[m.cellOf(c.x, c.z)] & 1)) ctx.fillRect(c.cx * CELL * k, c.cz * CELL * k, c.fw * CELL * k, c.fh * CELL * k);
    const fd = this.mmFogImg.data, vis = me.vis;
    for (let i = 0; i < n * n; i++) { fd[i * 4 + 3] = vis[i] & 2 ? 0 : vis[i] & 1 ? 110 : 235; }
    this.mmFog.getContext('2d')!.putImageData(this.mmFogImg, 0, 0);
    ctx.drawImage(this.mmFog, 0, 0, W, W);
    if (this.placing) { const pl = 3 + 2 * (0.5 + 0.5 * Math.sin(performance.now() * 0.006)); ctx.strokeStyle = '#5cff9a'; ctx.lineWidth = 1.5; for (const s of this.sites()) { ctx.beginPath(); ctx.arc(s.x * k, s.z * k, pl, 0, 6.283); ctx.stroke(); } }
    for (const s of m.spots) if (!s.taken && (vis[m.cellOf(s.x, s.z)] & 1)) { ctx.fillStyle = '#dfe8f2'; ctx.fillRect(s.x * k - 1, s.z * k - 1, 2, 2); }
    for (const u of g.units) {
      if (u.dead || u.inFactory || u.def.neutral) continue;
      const shown = this.r.shown(u);
      if (!shown && !(u.def.cls !== 'building' && (vis[m.cellOf(u.x, u.z)] & 4))) continue;
      const s = u.def.cls === 'building' ? Math.max(2, u.def.fw * CELL * k) : u.def.commander ? 5 : 3;
      ctx.fillStyle = this.selected.has(u) ? '#ffffff' : shown ? hex(TEAM_COLORS[u.team.id]) : '#ff8070';
      ctx.fillRect(u.x * k - s / 2, u.z * k - s / 2, s, s);
    }
    for (const pg of this.pings) if (pg.c === '#ff4030') { ctx.strokeStyle = pg.c; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(pg.x * k, pg.z * k, 4 + ((pg.t * 2) % 1) * 8, 0, 6.283); ctx.stroke(); }
    // view frustum
    const pts = [[0, 46], [innerWidth, 46], [innerWidth, innerHeight], [0, innerHeight]].map(p => this.r.pick(p[0], p[1]));
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1; ctx.beginPath();
    let first = true;
    for (const p of pts) { if (!p) continue; if (first) { ctx.moveTo(p.x * k, p.z * k); first = false; } else ctx.lineTo(p.x * k, p.z * k); }
    if (!first) { ctx.closePath(); ctx.stroke(); }
  }
}
