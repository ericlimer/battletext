// Tactical combat screen.

import { Screen, app } from './app';
import { UI } from '../engine/ui';
import { Display, COLS, ROWS } from '../engine/display';
import { C, lerp, scale, light, desaturate, healthColor, rgb, hex, lum } from '../engine/color';
import { Battle, Unit, BEvent, SIDE, MoveMode, attackArc, HitCalc, Assignment, structLoc } from '../combat/battle';
import { aiTakeTurn } from '../combat/ai';
import { MissionRuntime, MISSION_INFO } from '../combat/missions';
import { FX, lightAt } from '../combat/fx';
import { BIOME_INFO, MAP_STYLE_INFO, TERRAIN, dist, dirTo, DIRS, Structure, Terrain } from '../combat/terrain';
import { blockCell, topoCell, paint3d, perspective } from '../combat/heightview';
import { item, ItemDef } from '../data/items';
import { Component, frameGlyph } from '../game/frame';
import { has, health, ability, iconTag } from '../game/pilot';
import { portraitOf, portraitSize, drawPortrait, locTip } from './portrait';
import { track, flush } from '../game/telemetry';
import { TUNE, TUNE_DEFS, saveTune, resetTune, tuneDiff, applyPreset, REVIEWER_PRESET, OPTS, saveOpts } from '../game/tuning';
import { UnderFire, startUnderFire, underFireShot, underFireMelee, drawUnderFire } from './underfire';
import { drawDoll, heatBar, heatState, simpleBar, pipStr, frameTitle, classTag, skillLine, healthPips, weaponTip, locName } from './widgets';
import { wrap, vlen, pad } from '../engine/util';
import { sfx, weaponSfx, isMuted, setMuted } from '../engine/sound';

const MX = 0, MY = 1, VW = 50, VH = 36;
const TUNE_X = 2, TUNE_Y = 3, TUNE_W = 62, TUNE_H = 33; // attack-timing panel, over the map
const PX = 100, PW = 50;

/** Body order for listing what is mounted where ('Mech, then vehicle locations). */
const LOC_ORDER = ['HD', 'RA', 'RT', 'CT', 'LT', 'LA', 'RL', 'LL', 'T', 'F', 'L', 'R', 'B'];

type Mode = 'move' | 'look' | 'jump' | 'melee' | 'dfa' | 'facing' | 'called' | 'lock';

interface Reach { walk: Map<number, [number, number]>; sprint: Map<number, [number, number]>; jump: Map<number, [number, number]>; }

export class CombatScreen implements Screen {
  b: Battle;
  fx = new FX();
  camX = 0;
  camY = 0;
  sel: Unit | null = null;
  mode: Mode = 'move';
  reach: Reach | null = null;
  reachKey = '';
  pending: { tile: number; mode: MoveMode } | null = null;
  target: Unit | null = null;
  /** The target was chosen automatically after a move; the first click on it only confirms it. */
  autoPicked = false;
  tStruct: Structure | null = null;
  weaponsOff = new Set<Component>();
  multi = new Map<Component, Unit>();
  calledLoc: string | null = null;
  meleeTarget: Unit | null = null;
  queue: BEvent[] = [];
  wait = 0;
  shownPos = new Map<number, [number, number]>();
  animPos = new Map<number, [number, number]>();
  ghosts = new Set<number>();
  /** Tiles of structures already destroyed in the battle but whose destruction hasn't played yet. */
  structGhost = new Map<number, { terr: Terrain; sid: number }>();
  logLines: { text: string; color?: string; icon?: [string, string] }[] = [];
  flashMsg: { text: string; until: number; color?: string } | null = null;
  logScroll = { scroll: 0 };
  banner: { text: string; sub: string; t: number; color: string } | null = null;
  /** The volley being played out: who is shooting whom, and the damage landed so far. */
  vol: { a: Unit; t: Unit | null; tx: number; ty: number; n: number; fired: number; dmg: number; hits: number; shots: number; start: number; hp0: number; done: number; weapons: string[] } | null = null;
  /** Damage tallies that land on the HUD when their projectiles arrive. */
  tuneOpen = false; // attack-timing tuning panel ([T])
  lastVolley: BEvent[] = []; // the last volley's playback events, for replaying while tuning
  private recVolley: BEvent[] | null = null;
  uf: UnderFire | null = null; // the attack view's record sheet for the volley playing now
  volTicks: { at: number; dmg: number; hits: number; shots: number }[] = [];
  aim: { ax: number; ay: number; tx: number; ty: number; until: number; t0: number } | null = null;
  aiTimer = 0;
  speed = 1;
  /** Elevation display style, cycled with [Z] and remembered: shading, tint, contours, terraces, numbers. */
  // Stored by name so the list can change; everyone starts on Blocks
  elevMode = (() => { try { return Math.max(0, ELEV_MODES.indexOf(localStorage.getItem('bt.elevView') as ElevMode)); } catch { return 0; } })();
  get showHeights(): boolean { return ELEV_MODES[this.elevMode] === 'Tint'; }
  showHelp = false;
  /** Unit shown in the [I]nspect portrait view. */
  inspect: Unit | null = null;
  /** A lance member shown in the unit card for reference while another unit acts. */
  view: Unit | null = null;
  missionT0 = Date.now();
  confirmWithdraw = false;
  time = 0;
  facingDir = 0;
  hoverTile = -1;
  resultShown = false;
  lastActor: 'player' | 'ai' | 'none' = 'none';
  briefingOpen = true;
  deadFx = new Map<number, number>();
  autoplay = false;
  plan: { x: number; y: number; moved: MoveMode | null } | null = null;
  /** Destination under the cursor (or pending) and the evasion it would give. */
  preview: { tile: number; mode: MoveMode; steps: number; pips: number } | null = null;
  heatConfirm = false;
  hitFlash = new Map<number, number>();
  glyphs = new Map<number, string>();
  playingTeam = 0;

  constructor(public rt: MissionRuntime, public onDone: (rt: MissionRuntime) => void, public title = '') {
    this.b = rt.battle;
    this.b.start();
    const sp = rt.spec;
    track('mission_start', { type: sp.type, diff: sp.difficulty, biome: sp.biome, night: !!sp.night, title, lance: rt.playerUnits.map((u) => `${u.frame.defId}/${u.pilot?.callsign ?? '?'}`), enemies: rt.enemyUnits.length });
    this.missionT0 = Date.now();
    this.pull();
    const p = rt.playerUnits[0];
    if (p) this.centerOn(p.x, p.y);
    this.assignGlyphs();
    const q = new URLSearchParams(location.search);
    if (q.has('auto')) { this.autoplay = true; this.briefingOpen = false; this.speed = +(q.get('speed') ?? 1); }
  }

  /** Unique glyph per unit within a side: first unused letter of the chassis name. */
  assignGlyphs(): void {
    const used = new Set<string>(); // shared, so a tag never means two different units
    for (const side of [0, 1]) {
      for (const u of this.b.units.filter((x) => SIDE(x.team) === side)) {
        // Turrets and haulers are numbered; other vehicles get lower-case codes so they never read as 'Mechs
        if (u.frame.kind === 'turret' || u.tag === 'convoy') {
          const base = u.frame.kind === 'turret' ? 'τ' : '■';
          let n = 1; while (used.has(base + n)) n++;
          const g = n < 10 ? base + n : base; used.add(g); this.glyphs.set(u.id, g); u.mapTag = g; continue;
        }
        if (u.frame.kind === 'vehicle') {
          const code = u.frame.defId.toLowerCase().replace(/[^a-z]/g, '');
          let g = code.slice(0, 2);
          for (let k = 2; used.has(g) && k < code.length; k++) g = code[0] + code[k];
          for (let n = 2; used.has(g) && n < 10; n++) g = code[0] + String(n);
          used.add(g); this.glyphs.set(u.id, g); u.mapTag = g; continue;
        }
        // Two-letter designation from the BattleTech variant code (HBK-4G → HB, AS7-D → AS)
        const code = u.frame.defId.toUpperCase().replace(/[^A-Z]/g, '');
        let g = code.slice(0, 2);
        for (let k = 2; used.has(g) && k < code.length; k++) g = code[0] + code[k];
        for (let n = 2; used.has(g) && n < 10; n++) g = code[0] + String(n);
        used.add(g);
        this.glyphs.set(u.id, g);
        u.mapTag = g;
      }
    }
  }
  /** Exit zones and escape points implied by mission AI goals. */
  goalMarkers(): Map<number, { color: string; glyph: string; force?: boolean }> {
    const out = new Map<number, { color: string; glyph: string; force?: boolean }>();
    const m = this.b.map;
    for (const bc of m.beacons ?? []) {
      const col = bc.owner === 0 ? '#4ad4e8' : '#f0c040';
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = bc.x + dx, y = bc.y + dy;
        if (x < 0 || y < 0 || x >= m.w || y >= m.h) continue;
        out.set(y * m.w + x, dx || dy ? { color: col, glyph: '·' } : { color: col, glyph: '◎', force: true });
      }
    }
    if (m.cargo && m.cargo.carrier < 0) out.set(m.cargo.y * m.w + m.cargo.x, { color: '#f0c040', glyph: '◆', force: true });
    if (m.extract) {
      const ex = m.extract, r = Math.ceil(ex.r);
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const x = ex.x + dx, y = ex.y + dy;
        if (x < 0 || y < 0 || x >= m.w || y >= m.h || Math.hypot(dx, dy) > ex.r) continue;
        out.set(y * m.w + x, dx || dy ? { color: '#4ad48a', glyph: Math.hypot(dx, dy) > ex.r - 1 ? '»' : '·' } : { color: '#7af0b0', glyph: '◇', force: true });
      }
    }
    for (const u of this.b.units) {
      if (!u.alive || u.fled || !u.ai.goal) continue;
      const fleeing = u.tag === 'convoy' || (u as any)._fleeing || (u.tag === 'target' && this.b.seen[0].has(u.id));
      if (!fleeing) continue;
      const [gx, gy] = u.ai.goal;
      const col = SIDE(u.team) === 0 ? '#4ad48a' : '#e8503a';
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const x = Math.max(0, Math.min(m.w - 1, gx + dx)), y = Math.max(0, Math.min(m.h - 1, gy + dy));
        out.set(y * m.w + x, { color: col, glyph: SIDE(u.team) === 0 ? '»' : '×' });
      }
    }
    return out;
  }

  wasSeen = new Set<number>();
  ghostAt(i: number): boolean {
    const m = this.b.map;
    for (const id of this.ghosts) { const u = this.b.unit(id); if (u.y * m.w + u.x === i) return true; }
    return false;
  }

  glyphOf(u: Unit): string { return this.glyphs.get(u.id) ?? frameGlyph(u.frame); }

  // ---- Event plumbing --------------------------------------------------------------------
  pull(): void {
    for (const id of this.b.seen[0]) this.wasSeen.add(id);
    const evs = this.b.events.splice(0);
    for (const e of evs) {
      if (e.k === 'move' && !this.shownPos.has(e.u)) this.shownPos.set(e.u, e.path[0]);
      if (e.k === 'destroyed') this.ghosts.add(e.u);
      if (e.k === 'structure') { const st = this.b.map.structures[e.s]; for (const j of st.tiles) this.structGhost.set(j, { terr: st.terr ?? 'building', sid: st.id }); }
    }
    this.queue.push(...evs);
  }

  visibleUnit(u: Unit): boolean {
    return SIDE(u.team) === 0 || this.b.seen[0].has(u.id);
  }

  private playNext(): void {
    const e = this.queue.shift()!;
    const b = this.b;
    const replay = !!(e as any).replay;
    if (!replay) this.trackEvent(e);
    // Keep the last volley's playback so the tuning panel can replay it
    if (!replay) {
      if (e.k === 'volley') this.recVolley = [];
      if (this.recVolley && ['volley', 'fire', 'float', 'boom', 'status', 'volleyEnd'].includes(e.k)) this.recVolley.push(e);
      if (e.k === 'volleyEnd' && this.recVolley) { this.lastVolley = this.recVolley; this.recVolley = null; }
    }
    if ('u' in e && typeof (e as any).u === 'number' && e.k !== 'destroyed') { const pu = b.units.find((q) => q.id === (e as any).u); if (pu) this.playingTeam = SIDE(pu.team); }
    const sp = this.speed;
    switch (e.k) {
      case 'round':
        this.banner = { text: `ROUND ${e.round}`, sub: '', t: 1.4, color: C.accent };
        sfx('alert');
        this.wait = 0.35 / sp;
        break;
      case 'phase':
        this.wait = 0.05;
        break;
      case 'activate': {
        const u = b.unit(e.u);
        if (u.team === 0 || this.visibleUnit(u)) this.ensureVisible(u.x, u.y);
        this.wait = u.team === 0 ? 0 : 0.12 / sp;
        break;
      }
      case 'move': {
        const u = b.unit(e.u);
        const vis = u.team === 0 || SIDE(u.team) === 0 || this.b.seen[0].has(u.id) || this.tileSeenNow(e.path[0]);
        if (!vis) { this.shownPos.delete(e.u); this.wait = 0; break; }
        const path = e.path;
        const stepT = (e.mode === 'jump' ? 0.5 : 0.075 * path.length) / sp;
        let t = 0;
        const total = stepT;
        let lastStep = -1;
        if (e.mode === 'jump') sfx('jump');
        const tick = () => {
          const f = Math.min(1, t / total);
          if (e.mode === 'jump') {
            const [x0, y0] = path[0], [x1, y1] = path[path.length - 1];
            this.animPos.set(e.u, [x0 + (x1 - x0) * f, y0 + (y1 - y0) * f - Math.sin(f * Math.PI) * 1.5]);
            if (Math.random() < 0.5) this.fx.parts.push({ x: x0 + (x1 - x0) * f, y: y0 + (y1 - y0) * f - Math.sin(f * Math.PI) * 1.5 + 0.6, vx: 0, vy: 1, life: 0, max: 0.3, glyph: ['*', '·'], c0: '#ffd060', c1: '#a03010', light: 1.5 });
          } else {
            const k = f * (path.length - 1);
            const i = Math.min(path.length - 2, Math.floor(k));
            const fr = k - i;
            const [ax, ay] = path[i], [bx, by] = path[i + 1];
            this.animPos.set(e.u, [ax + (bx - ax) * fr, ay + (by - ay) * fr]);
            if (i !== lastStep && u.frame.kind === 'mech') { lastStep = i; sfx('step', 0, 0.4 + frameTonsOf(u) / 150); }
          }
          const [px, py] = this.animPos.get(e.u)!;
          if (u.team === 0 || this.visibleUnit(u)) this.ensureVisible(Math.round(px), Math.round(py), 4);
        };
        this.anims.push({ dur: total, step: (dt) => { t += dt; tick(); }, done: () => { this.animPos.delete(e.u); this.shownPos.delete(e.u); } });
        this.wait = total;
        break;
      }
      case 'face':
        this.wait = 0;
        break;
      case 'volley': {
        const a = b.unit(e.u), t = e.t >= 0 ? b.unit(e.t) : null;
        const seen = SIDE(a.team) === 0 || b.seen[0].has(a.id) || (t && SIDE(t.team) === 0);
        let hp0 = 0;
        if (t) { for (const k in t.frame.maxArmor) hp0 += t.frame.armor[k]; for (const k in t.frame.maxStruct) hp0 += Math.max(0, t.frame.struct[k]); }
        this.vol = { a, t, tx: e.tx, ty: e.ty, n: e.n, fired: 0, dmg: 0, hits: 0, shots: 0, start: this.time, hp0, done: 0, weapons: [] };
        this.volTicks = [];
        this.uf = seen && t && (SIDE(t.team) === 0 || this.visibleUnit(t)) ? startUnderFire(a, t, b.displayName(a), b.displayName(t), e.arm0 && e.str0 ? { arm: e.arm0, str: e.str0 } : undefined) : null;
        if (seen) {
          // Aim: the camera frames the target and a targeting line draws in before the first shot
          if (t && this.visibleUnit(t)) this.ensureVisible(e.tx, e.ty, 8);
          const [ax, ay] = this.posOf(a);
          this.aim = { ax, ay, tx: e.tx, ty: e.ty, until: this.time + TUNE.aim / sp, t0: this.time };
          this.wait = TUNE.aim / sp;
        } else this.wait = 0.1 / sp;
        break;
      }
      case 'volleyEnd':
        if (this.uf) this.uf.until = this.time + TUNE.sheetHold;
        if (this.vol) {
          this.vol.done = this.time;
          // Let the result sink in; heavier volleys hold longer
          this.wait = (this.vol.fired ? TUNE.endHold + Math.min(0.5, this.vol.dmg / 200) : 0.2) / sp;
        }
        break;
      case 'fire': {
        const dur = this.animateFire(e);
        // Support weapons after a melee blow land on the same sheet
        if (this.uf) { underFireShot(this.uf, e, this.time + (dur * TUNE.impactAt) / sp); if (this.uf.until !== Infinity) this.uf.until = Math.max(this.uf.until, this.time + dur / sp + TUNE.sheetHold); }
        if (this.vol) {
          this.vol.fired++;
          this.vol.weapons.push(item(e.w).short);
          this.volTicks.push({ at: this.time + (dur * TUNE.impactAt) / sp, dmg: e.total, hits: e.shots.filter((x) => x.hit).length, shots: e.shots.length });
        }
        // Same weapon next: fire as a ripple. A new weapon group gets a beat of its own
        const nx = this.queue.find((q) => q.k === 'fire' || q.k === 'volleyEnd');
        const sameGroup = nx && nx.k === 'fire' && nx.w === e.w && nx.u === e.u;
        // A weapon that misses with every shot doesn't earn the full beat
        const ms = e.shots.every((x) => !x.hit) ? TUNE.missScale : 1;
        this.wait = (sameGroup ? Math.max(0.16, dur * TUNE.ripple * ms) : (dur + TUNE.groupGap) * ms) / sp;
        break;
      }
      case 'melee': {
        const a = b.unit(e.u), t = b.unit(e.t);
        if ((SIDE(a.team) === 0 || b.seen[0].has(a.id) || SIDE(t.team) === 0) && (SIDE(t.team) === 0 || this.visibleUnit(t))) {
          this.uf = startUnderFire(a, t, b.displayName(a), b.displayName(t), e.arm0 && e.str0 ? { arm: e.arm0, str: e.str0 } : undefined);
          underFireMelee(this.uf, e, this.time + 0.05);
          this.uf.until = this.time + 0.45 / sp + 2;
        }
        const [ax, ay] = this.posOf(a), [tx, ty] = this.posOf(t);
        this.fx.parts.push({ x: tx, y: ty, vx: 0, vy: 0, life: 0, max: 0.3, glyph: e.hit ? '✶' : '·', c0: '#ffffff', c1: '#f0a830', light: e.hit ? 3 : 0 });
        sfx('melee', 0, e.hit ? 1 : 0.4);
        if (e.hit) { this.fx.sparks(tx, ty, 10, ['#ffe0a0', '#a04010'], 4); this.fx.shake = 0.4; this.fx.float(tx, ty, `${e.dmg}`, '#f0d050', true); }
        else this.fx.float(tx, ty, 'MISS', '#889');
        void ax; void ay;
        this.wait = 0.45 / sp;
        break;
      }
      case 'float':
        if (this.tileVisibleXY(e.x, e.y) || this.unitVisibleAt(e.x, e.y) || this.ghostAt(e.y * this.b.map.w + e.x)) {
          this.fx.float(e.x, e.y, e.text, e.color, e.big);
          if (e.text.startsWith('CRIT')) sfx('crit');
          if (e.text === 'KNOCKDOWN') { this.fx.sparks(e.x, e.y, 12, ['#c0b090', '#403a30'], 2.2, 0, 0.9); this.fx.shake = Math.max(this.fx.shake, 0.3); sfx('melee', 0, 0.6); }
        }
        this.wait = 0.02;
        break;
      case 'log':
        if (!this.mergeLog(e.text)) {
          // Lines about one of your pilots carry that pilot's icon in the margin
          const pu = this.rt.playerUnits.find((u) => u.pilot && e.text.startsWith(u.pilot.callsign));
          this.logLines.push({ text: e.text, color: e.color, icon: pu?.pilot ? [pu.pilot.sigil, pu.pilot.color] : undefined });
        }
        if (this.logLines.length > 400) this.logLines.splice(0, 100);
        this.logScroll.scroll = 1e9;
        this.wait = 0;
        break;
      case 'boom':
        this.fx.explosion(e.x, e.y, e.size);
        { const m = this.b.map; const rr = e.size >= 3 ? 2 : e.size >= 2 ? 1 : 0;
          for (let dy = -rr; dy <= rr; dy++) for (let dx = -rr; dx <= rr; dx++) { const xx = e.x + dx, yy = e.y + dy; if (xx >= 0 && yy >= 0 && xx < m.w && yy < m.h) m.scorch[yy * m.w + xx] = Math.max(m.scorch[yy * m.w + xx], 1 - Math.hypot(dx, dy) / (rr + 1.5)); } }
        sfx(e.size >= 3 ? 'bigboom' : 'boom', 0, e.size >= 2 ? 1 : 0.6);
        this.wait = (e.size >= 3 ? 0.35 : 0.15) / sp;
        break;
      case 'destroyed': {
        this.ghosts.delete(e.u);
        const u = b.unit(e.u);
        if (e.how !== 'fled') { this.deadFx.set(u.y * b.map.w + u.x, this.time); if (u.frame.kind === 'mech' && e.how !== 'eject' && e.how !== 'pilot') { this.fx.flash = Math.max(this.fx.flash, 0.35); this.fx.shake = Math.max(this.fx.shake, 0.6); this.fx.glitch = Math.max(this.fx.glitch, 0.8); if (SIDE(u.team) === 0) this.fx.hurt = 1; } }
        this.wait = 0.2 / sp;
        break;
      }
      case 'structure': {
        // Now it falls: drop the ghost, blow it up and leave the rubble
        const st = b.map.structures[e.s];
        for (const j of st.tiles) this.structGhost.delete(j);
        const cx = st.tiles.reduce((a, j) => a + (j % b.map.w), 0) / st.tiles.length, cy = st.tiles.reduce((a, j) => a + ((j / b.map.w) | 0), 0) / st.tiles.length;
        this.fx.explosion(Math.round(cx), Math.round(cy), st.tiles.length >= 6 ? 3 : 2);
        this.fx.shake = Math.max(this.fx.shake, 0.5);
        sfx('bigboom', 0, 0.8);
        this.wait = 0.35 / sp;
        break;
      }
      case 'status':
        if (e.text === 'KNOCKDOWN') this.fx.sparks(this.b.unit(e.u).x, this.b.unit(e.u).y, 10, ['#b0a080', '#403a30'], 2, 0, 0.8);
        this.fx.float(b.unit(e.u).x, b.unit(e.u).y, e.text, e.color);
        this.wait = 0.05;
        break;
      case 'end':
        this.wait = 0.8;
        break;
    }
  }

  anims: { dur: number; step: (dt: number) => void; done: () => void; t?: number }[] = [];

  private unitVisibleAt(x: number, y: number): boolean {
    const u = this.b.units.find((q) => q.x === x && q.y === y);
    return !!u && (SIDE(u.team) === 0 || this.b.seen[0].has(u.id));
  }

  private tileSeenNow(p: [number, number]): boolean {
    return !!this.b.visibleTiles[p[1] * this.b.map.w + p[0]];
  }
  private tileVisibleXY(x: number, y: number): boolean {
    return !!this.b.visibleTiles[Math.round(y) * this.b.map.w + Math.round(x)];
  }

  /** Telemetry: what the player does and how the mission goes. */
  private trackEvent(e: BEvent): void {
    const b = this.b;
    const mine = (id: number) => { const u = b.units.find((q) => q.id === id); return u && u.team === 0 ? u : null; };
    switch (e.k) {
      case 'round': track('round', { r: e.round, s: Math.round((Date.now() - this.missionT0) / 1000) }); break;
      case 'volley': { const u = mine(e.u); if (u) track('p_attack', { r: b.round, u: u.frame.defId, n: e.n, auto: this.autoplay }); break; }
      case 'move': { const u = mine(e.u); if (u) track('p_move', { r: b.round, u: u.frame.defId, mode: e.mode, steps: e.path.length - 1 }); break; }
      case 'melee': { const u = mine(e.u); if (u) track('p_melee', { r: b.round, dfa: e.dfa, hit: e.hit }); break; }
      case 'destroyed': { const u = b.units.find((q) => q.id === e.u); if (u) track('destroyed', { r: b.round, side: SIDE(u.team), u: u.frame.defId, how: e.how }); break; }
      case 'end': {
        const rt = this.rt;
        track('mission_end', { result: e.result, rounds: b.round, s: Math.round((Date.now() - this.missionT0) / 1000), lost: rt.playerUnits.filter((u) => !u.alive).length, kills: rt.enemyUnits.filter((u) => !u.alive && !u.fled).length, objectives: rt.objectives.map((o) => `${o.id}:${o.status}`), elevMode: ELEV_MODES[this.elevMode], speed: this.speed });
        void flush();
        break;
      }
    }
  }

  /** For bookmarks: what the battle looks like right now. */
  describe(): Record<string, unknown> {
    const b = this.b, ht = this.hoverTile, m = b.map;
    const hu = ht >= 0 ? b.unitAt(ht % m.w, (ht / m.w) | 0) : undefined;
    return {
      mission: this.rt.spec.type, round: b.round, phase: b.phase,
      selected: this.sel ? `${this.sel.frame.defId}/${this.sel.name}` : null,
      target: this.target ? `${this.target.frame.defId}` : null,
      hoverTile: ht >= 0 ? { x: ht % m.w, y: (ht / m.w) | 0, terrain: m.terr[ht], elev: m.elev[ht], unit: hu ? `${hu.frame.defId} team${hu.team}` : null } : null,
      mode: this.mode, elevView: ELEV_MODES[this.elevMode], log: this.logLines.slice(-6).map((l) => l.text),
    };
  }

  posOf(u: Unit): [number, number] {
    return this.animPos.get(u.id) ?? this.shownPos.get(u.id) ?? [u.x, u.y];
  }

  private animateFire(e: Extract<BEvent, { k: 'fire' }>): number {
    const b = this.b;
    const a = b.unit(e.u);
    const w = item(e.w);
    const base = w.base;
    const tu = e.t >= 0 ? b.unit(e.t) : null;
    const [tx, ty] = tu ? this.posOf(tu) : [e.tx, e.ty];
    let [ax, ay] = this.posOf(a);
    if (SIDE(a.team) === 1 && !b.seen[0].has(a.id)) {
      // Don't reveal a hidden shooter: fire streaks in from its general direction
      const dd = Math.hypot(ax - tx, ay - ty) || 1;
      ax = tx + ((ax - tx) / dd) * 6; ay = ty + ((ay - ty) / dd) * 6;
    }
    const shots = e.shots;
    let dur = 0.3;
    const missPt = () => {
      const ang = Math.random() * Math.PI * 2, r = 0.8 + Math.random() * 1.6;
      return [tx + Math.cos(ang) * r, ty + Math.sin(ang) * r];
    };
    sfx(weaponSfx(base), 0, 0.9);
    const impact = (x: number, y: number, hit: boolean, big: number) => {
      if (hit) { sfx('hit', 0, 0.5 + big * 0.2); if (tu) this.hitFlash.set(tu.id, this.time); }
      if (hit) this.fx.sparks(x, y, 3 + big * 2, ['#ffe8a0', '#c04010'], 2 + big);
      else this.fx.sparks(x, y, 2, ['#8a7a60', '#3a3228'], 1.5);
    };
    if (base === 'ML' || base === 'LL' || base === 'SL') {
      const col = base === 'LL' ? '#ff4040' : base === 'SL' ? '#ff7050' : '#ff2a2a';
      const s = shots[0];
      const [ex, ey] = s.hit ? [tx, ty] : missPt();
      this.fx.beam(ax, ay, ex, ey, col, '#ffd0d0', base === 'LL' ? 0.45 : 0.3, 0);
      impact(ex, ey, s.hit, base === 'LL' ? 2 : 1);
      dur = 0.45 / TUNE.shotSpeed;
    } else if (base === 'PPC') {
      const s = shots[0];
      const [ex, ey] = s.hit ? [tx, ty] : missPt();
      this.fx.beam(ax, ay, ex, ey, '#60a8ff', '#ffffff', 0.5, 0, true);
      this.fx.sparks(ex, ey, s.hit ? 10 : 3, ['#e0f0ff', '#2050c0'], 3);
      if (s.hit) this.fx.flash = Math.max(this.fx.flash, 0.12);
      dur = 0.6 / TUNE.shotSpeed;
    } else if (base === 'FL') {
      for (let i = 0; i < 14; i++) {
        const f = Math.random();
        this.fx.parts.push({ x: ax, y: ay, vx: (tx - ax) * (1.5 + f) + (Math.random() - 0.5) * 2, vy: (ty - ay) * (1.5 + f) + (Math.random() - 0.5) * 2, life: 0, max: 0.4 + Math.random() * 0.2,
          glyph: ['*', '≈', '~', '^'], c0: '#ffe070', c1: '#c02010', delay: i * 0.02, light: 1.8, lc: '#ff7020' });
      }
      dur = 0.45;
    } else if (base === 'MG') {
      shots.forEach((s, i) => {
        const [ex, ey] = s.hit ? [tx + (Math.random() - 0.5) * 0.4, ty + (Math.random() - 0.5) * 0.4] : missPt();
        this.fx.projectile(ax, ay, ex, ey, '·', '#fff0a0', '#f0a030', 45, i * 0.06, () => impact(ex, ey, s.hit, 0));
        this.fx.projectile(ax, ay, ex, ey, '·', '#fff0a0', '#f0a030', 45, i * 0.06 + 0.03);
      });
      dur = 0.3;
    } else if (base.startsWith('AC') || base === 'GAUSS') {
      const s = shots[0];
      const [ex, ey] = s.hit ? [tx, ty] : missPt();
      const big = base === 'AC20' ? 3 : base === 'AC10' ? 2 : base === 'GAUSS' ? 2 : 1;
      const glyph = base === 'AC20' ? '●' : base === 'GAUSS' ? '◆' : base === 'AC10' ? '•' : '·';
      const color = base === 'GAUSS' ? '#d0e8ff' : '#ffd060';
      // muzzle flash
      this.fx.parts.push({ x: ax, y: ay, vx: 0, vy: 0, life: 0, max: 0.15, glyph: '*', c0: '#ffffff', c1: '#f0a030', light: 2.5 });
      const tt = this.fx.projectile(ax, ay, ex, ey, glyph, color, '#f08030', base === 'GAUSS' ? 70 : 38, 0.02, () => {
        impact(ex, ey, s.hit, big);
        if (s.hit && big >= 3) { this.fx.shake = 0.5; this.fx.parts.push({ x: ex, y: ey, vx: 0, vy: 0, life: 0, max: 0.3, glyph: '✶', c0: '#ffffff', c1: '#f08030', light: 3.5 }); }
      });
      if (base === 'AC2') this.fx.projectile(ax, ay, ex, ey, '·', color, '#f08030', 38, 0.1);
      dur = tt + 0.15;
    } else {
      // Missiles
      const lrm = base.startsWith('LRM');
      for (let k = 0; k < 4; k++) this.fx.parts.push({ x: ax + (Math.random() - 0.5) * 0.6, y: ay + (Math.random() - 0.5) * 0.6, vx: (Math.random() - 0.5) * 0.8, vy: -0.3 - Math.random() * 0.4, life: 0, max: 0.9 + Math.random() * 0.6, glyph: ['░', '░'], c0: '#9a9088', c1: '#2a2826', delay: k * 0.05 });
      let last = 0;
      shots.forEach((s, i) => {
        const [ex, ey] = s.hit ? [tx + (Math.random() - 0.5) * 0.8, ty + (Math.random() - 0.5) * 0.8] : missPt();
        const arc = lrm ? (e.indirect ? 5 : 2.5) * (Math.random() < 0.5 ? 1 : -1) * (0.6 + Math.random() * 0.6) : (Math.random() - 0.5) * 1.2;
        const d = (i * (lrm ? 0.06 : 0.08)) / TUNE.shotSpeed;
        const t = this.fx.projectile(ax, ay, ex, ey, lrm ? '•' : '*', '#ffe0a0', '#f07030', lrm ? 15 : 19, d, () => {
          if (s.hit) { this.fx.parts.push({ x: ex, y: ey, vx: 0, vy: 0, life: 0, max: 0.25, glyph: '*', c0: '#fff0c0', c1: '#c04010', light: 2 }); }
          else impact(ex, ey, false, 0);
        }, arc, '·');
        last = Math.max(last, d + t);
      });
      dur = Math.min(2.2, last + 0.15);
    }
    if (e.total > 0 && tu) this.fx.float(tx, ty, `${e.total}`, e.total >= 60 ? '#ffd050' : '#f2f6f8', e.total >= 60, dur * 0.8);
    else if (tu) this.fx.float(tx, ty, 'MISS', '#6d7f8a', false, dur * 0.8);
    return Math.max(0.25, dur);
  }

  // ---- Camera ---------------------------------------------------------------------------
  centerOn(x: number, y: number): void {
    const m = this.b.map;
    this.camX = Math.round(x - VW / 2); this.camY = Math.round(y - VH / 2);
    this.clampCam();
  }
  /** Keeps the view on the map; a map narrower or shorter than the view is centred in it. */
  clampCam(): void {
    const m = this.b.map;
    this.camX = m.w <= VW ? -Math.floor((VW - m.w) / 2) : Math.max(0, Math.min(m.w - VW, this.camX));
    this.camY = m.h <= VH ? -Math.floor((VH - m.h) / 2) : Math.max(0, Math.min(m.h - VH, this.camY));
  }
  ensureVisible(x: number, y: number, margin = 6): void {
    if (x < this.camX + margin || x >= this.camX + VW - margin || y < this.camY + margin || y >= this.camY + VH - margin) this.centerOn(x, y);
  }

  // ---- Selection & reach ----------------------------------------------------------------
  playerTurn(): boolean {
    return !this.b.result && this.queue.length === 0 && this.anims.length === 0 && this.lastActor === 'player';
  }

  canAct(u: Unit | null): u is Unit {
    return !!u && u.team === 0 && u.alive && !u.acted && u.phase === this.b.phase;
  }

  select(u: Unit): void {
    if (this.b.active && this.b.active !== u) return; // must finish current activation
    this.sel = u;
    this.view = null;
    this.clearTargeting();
    this.mode = 'move';
    this.pending = null;
    this.reach = null;
    this.ensureVisible(u.x, u.y);
  }

  clearTargeting(): void {
    this.target = null;
    this.tStruct = null;
    this.weaponsOff.clear();
    this.multi.clear();
    this.calledLoc = null;
    this.meleeTarget = null;
  }

  getReach(u: Unit): Reach {
    const key = `${u.id}:${u.x},${u.y}:${u.moved}:${this.b.round}:${this.b.units.filter((x) => x.alive).map((x) => x.x + ',' + x.y).join(';')}`;
    if (this.reach && this.reachKey === key) return this.reach;
    const moving = !u.moved && !u.cannotMove && !u.prone && !(u.attacked && !has(u.pilot ?? undefined, 'ace'));
    const empty = new Map<number, [number, number]>();
    this.reach = {
      walk: moving ? this.b.reachable(u, 'walk') : empty,
      sprint: moving && !u.attacked ? this.b.reachable(u, 'sprint') : empty,
      jump: moving && u.stats.jump > 0 ? this.b.reachable(u, 'jump') : empty,
    };
    this.reachKey = key;
    return this.reach;
  }

  commit(u: Unit): boolean {
    if (this.b.active === u) return true;
    if (this.b.active) return false;
    const ok = this.b.beginActivation(u);
    this.pull();
    this.reach = null;
    if (!ok) { this.afterActivation(); return false; }
    return true;
  }

  afterActivation(): void {
    this.clearTargeting();
    this.mode = 'move';
    this.pending = null;
    this.reach = null;
    this.heatConfirm = false;
    // Keep showing the unit that just acted; the idle loop selects the next one once
    // its animations have finished playing.
  }

  /** The three tiles in reach (walk or jump) that give the most expected damage on the target, ranked 1..3. */
  bestKey = ''; bestCache: Map<number, { rank: number; ev: number; mode: MoveMode }> | null = null;
  bestSpots(u: Unit, t: Unit, reach: Reach): Map<number, { rank: number; ev: number; mode: MoveMode }> {
    const b = this.b, m = b.map;
    const key = `${this.reachKey}|${t.id}:${t.x},${t.y}|${this.mode}|${[...this.weaponsOff].length}`;
    if (this.bestCache && this.bestKey === key) return this.bestCache;
    const ws = b.weaponsOf(u).filter((w) => !this.weaponsOff.has(w));
    const tiles = new Map<number, MoveMode>();
    if (this.mode === 'jump') for (const i of reach.jump.keys()) tiles.set(i, 'jump'); else for (const i of reach.walk.keys()) tiles.set(i, 'walk');
    tiles.set(u.y * m.w + u.x, u.moved ?? 'walk');
    const here = b.expectedDamage(u, t, { x: u.x, y: u.y, moved: u.moved }, ws);
    const scored: [number, number, MoveMode][] = [];
    for (const [i, mode] of tiles) {
      const x = i % m.w, y = (i / m.w) | 0;
      const ev = (x === u.x && y === u.y) ? here : b.expectedDamage(u, t, { x, y, moved: mode }, ws);
      if (ev > 0) scored.push([i, ev, mode]);
    }
    scored.sort((p, q) => q[1] - p[1] || dist(p[0] % m.w, (p[0] / m.w) | 0, u.x, u.y) - dist(q[0] % m.w, (q[0] / m.w) | 0, u.x, u.y));
    const out = new Map<number, { rank: number; ev: number; mode: MoveMode }>();
    // Only worth showing when moving actually beats standing still
    if (scored.length && scored[0][1] > here + 0.5) scored.slice(0, 3).forEach(([i, ev, mode], k) => out.set(i, { rank: k + 1, ev, mode }));
    this.bestKey = key; this.bestCache = out;
    return out;
  }

  // ---- Undo move (an option in the [T] panel) ----------------------------------------------
  undoSnap: { u: Unit; x: number; y: number; facing: number; runDir: number | undefined; moved: MoveMode | null; movedSteps: number; pips: number; heat: number; stab: number; guarded: boolean; entrenched: boolean; struct: number; seen: Set<string>; acted: number; round: number } | null = null;
  snapUnit(u: Unit): NonNullable<CombatScreen['undoSnap']> {
    const b = this.b;
    return { u, x: u.x, y: u.y, facing: u.facing, runDir: u.runDir, moved: u.moved, movedSteps: u.movedSteps, pips: u.pips, heat: u.heat, stab: u.stab, guarded: u.guarded, entrenched: u.entrenched,
      struct: Object.values(u.frame.struct).reduce((a, v) => a + Math.max(0, v), 0), seen: new Set([...b.seen[0]].map(String)), acted: b.units.filter((v) => v.acted).length, round: b.round };
  }
  /** Why the last move can't be taken back, or null if it can. */
  undoBlocked(): string | null {
    const s = this.undoSnap, b = this.b;
    if (!OPTS.undo) return 'Undo is switched off ([T] panel).';
    if (!s) return 'Nothing to undo.';
    const u = s.u;
    if (b.result || !u.alive || b.round !== s.round) return 'Too late to undo.';
    if (u.attacked) return 'Already fired this activation.';
    if (b.active && b.active !== u) return 'Another unit is acting.';
    if (b.units.filter((v) => v.acted).length !== s.acted + (u.acted ? 1 : 0)) return 'Another unit has acted since.';
    if (Object.values(u.frame.struct).reduce((a, v) => a + Math.max(0, v), 0) !== s.struct) return 'The \'Mech took damage since.';
    if ([...b.seen[0]].some((id) => !s.seen.has(String(id)))) return 'The move revealed new contacts.';
    if (this.queue.length || this.anims.length) return 'Wait for the action to finish.';
    return null;
  }
  undoMove(): void {
    const s = this.undoSnap, b = this.b;
    if (!s || this.undoBlocked()) return;
    const u = s.u;
    Object.assign(u, { x: s.x, y: s.y, facing: s.facing, runDir: s.runDir, moved: s.moved, movedSteps: s.movedSteps, pips: s.pips, heat: s.heat, stab: s.stab, guarded: s.guarded, entrenched: s.entrenched });
    u.acted = false;
    b.active = u;
    b.updateVisibility();
    this.undoSnap = null;
    this.select(u);
    this.mode = 'move'; this.pending = null; this.reach = null;
    b.say(`${u.name}: move taken back.`, '#6d7f8a');
    this.pull();
  }

  endActivation(u: Unit): void {
    this.b.finishActivation(u);
    this.pull();
    this.afterActivation();
  }

  doMove(u: Unit, tile: number, mode: MoveMode): void {
    if (!this.commit(u)) return;
    const r = this.getReach(u);
    const map = mode === 'walk' ? r.walk : mode === 'sprint' ? r.sprint : r.jump;
    if (!map.has(tile)) return;
    const path = this.b.pathTo(u, map, tile, mode);
    this.undoSnap = this.snapUnit(u);
    this.b.move(u, path, mode);
    this.pull();
    this.pending = null;
    this.reach = null;
    if (mode === 'sprint' || (u.attacked && has(u.pilot ?? undefined, 'ace'))) { this.mode = 'facing'; this.facingDir = u.facing; }
    else this.mode = 'move';
    this.autoTarget(u);
  }

  autoTarget(u: Unit): void {
    // Keep current target if still valid; else pick the best visible enemy in range
    const cands = this.b.enemiesOf(u).filter((e) => this.b.seen[0].has(e.id));
    const valid = (t: Unit) => this.b.weaponsOf(u).some((w) => this.b.hitChance(u, t, item(w.id)).ok);
    this.autoPicked = true;
    if (this.target && this.target.alive && valid(this.target)) return;
    this.target = null;
    let best: Unit | null = null, bv = 0;
    for (const t of cands) {
      const ev = this.b.expectedDamage(u, t, u);
      if (ev > bv) { bv = ev; best = t; }
    }
    if (best && u.moved) this.target = best;
  }

  selectedWeapons(u: Unit, t: Unit | null, s: Structure | null = null): Component[] {
    return this.b.weaponsOf(u).filter((w) => {
      if (this.weaponsOff.has(w)) return false;
      if (this.multi.size && this.multi.has(w)) return false;
      if (!this.b.hasAmmo(u, w)) return false;
      const hc = this.b.hitChance(u, t, item(w.id), u, undefined, false, s ?? undefined);
      return hc.ok;
    });
  }

  /** Every weapon that would fire right now, grouped by target (primary first, then multi-target picks). */
  firePlan(u: Unit): Assignment[] {
    const plan: Assignment[] = [];
    if (this.target || this.tStruct) plan.push({ target: this.target, struct: this.tStruct, weapons: this.selectedWeapons(u, this.target, this.tStruct) });
    const groups = new Map<Unit, Component[]>();
    for (const [w, t] of this.multi) { if (!groups.has(t)) groups.set(t, []); groups.get(t)!.push(w); }
    for (const [t, ws] of groups) plan.push({ target: t, weapons: ws.filter((w) => this.b.hitChance(u, t, item(w.id)).ok && this.b.hasAmmo(u, w)) });
    return plan;
  }

  /** Weapon count, expected damage and heat for the whole volley. */
  fireSummary(u: Unit): { n: number; ev: number; heat: number; red: number } {
    const from = this.plan ?? u;
    const plan = this.firePlan(u);
    const total = plan.reduce((a, p) => a + p.weapons.length, 0);
    // Breaching Shot: a single weapon ignores cover and guard
    const breach = has(u.pilot ?? undefined, 'breaching') && total === 1;
    let n = 0, ev = 0, heat = 0, red = 1;
    for (const p of plan) {
      n += p.weapons.length;
      for (const wc of p.weapons) heat += item(wc.id).heat ?? 0;
      if (p.target) {
        const t = p.target;
        const cov = TERRAIN[this.b.map.terr[t.y * this.b.map.w + t.x]].cover;
        const r = breach ? 1 : (1 - cov) * (t.guarded && attackArc(t, from.x, from.y) !== 'rear' ? 0.6 : 1);
        if (t === this.target) red = r;
        ev += this.b.expectedDamage(u, t, from, p.weapons) * r;
      } else if (p.struct) for (const wc of p.weapons) { const w = item(wc.id); const hc = this.b.hitChance(u, null, w, from, undefined, false, p.struct); if (hc.ok) ev += (hc.chance / 100) * (w.dmg ?? 0) * (w.shots ?? 1); }
    }
    return { n, ev, heat, red };
  }

  /** Why nothing can fire at the current target, for the hint line. */
  noFireReason(u: Unit): string {
    const ws = this.b.weaponsOf(u);
    if (!ws.length) return 'No working weapons.';
    if (ws.every((w) => this.weaponsOff.has(w))) return 'All weapons are toggled off.';
    const hc = ws.map((w) => this.b.hitChance(u, this.target, item(w.id), this.plan ?? u, undefined, false, this.tStruct ?? undefined));
    const maxR = Math.max(...ws.map((w) => item(w.id).lr ?? 0));
    const d = hc[0]?.range ?? 0;
    if (d > maxR) return `Out of range: ${d.toFixed(1)} tiles, longest weapon reaches ${maxR}.`;
    return hc.find((h) => !h.ok)?.reason ?? 'No weapon can fire.';
  }

  fire(u: Unit): void {
    if (!this.b.canAttack(u)) return;
    const plan = this.firePlan(u);
    const total = plan.reduce((a, p) => a + p.weapons.length, 0);
    if (!total) { if (this.target || this.tStruct) this.flashMsg = { text: this.noFireReason(u), until: this.time + 3 }; return; }
    if (this.b.isMech(u) && this.b.projectedHeat(u, plan.flatMap((p) => p.weapons)) >= u.stats.heatCap && !this.heatConfirm) {
      this.heatConfirm = true;
      this.b.say('WARNING: this attack will SHUT DOWN your \'Mech. Fire again to confirm.', '#ff6a2a');
      this.pull();
      return;
    }
    if (!this.commit(u)) return;
    let called: string | undefined;
    if (this.calledLoc && this.target) {
      if (this.b.resolve[0] >= this.b.resolveCost()) { this.b.resolve[0] -= this.b.resolveCost(); called = this.calledLoc; this.b.say(`${u.name} uses PRECISION STRIKE on the ${locName(called)}.`, C.accent); }
    }
    this.b.attack(u, plan, called);
    this.pull();
    if (u.alive && has(u.pilot ?? undefined, 'ace') && !u.moved && !u.cannotMove && !u.prone) {
      this.clearTargeting();
      this.mode = 'move';
      this.b.say(`${u.name} (Ace Pilot) may still move.`, C.cyan);
      this.pull();
      return;
    }
    if (u.alive) this.endActivation(u); else this.afterActivation();
  }

  // ---- Main loop ----------------------------------------------------------------------
  frameDt = 0;
  render(ui: UI, dt: number): void {
    this.time += dt;
    this.frameDt = dt;
    const sp = this.speed;
    this.fx.update(dt * sp);
    for (const a of this.anims) { a.t = (a.t ?? 0) + dt * sp; a.step(dt * sp); }
    const doneA = this.anims.filter((a) => (a.t ?? 0) >= a.dur);
    for (const a of doneA) a.done();
    this.anims = this.anims.filter((a) => (a.t ?? 0) < a.dur);
    if (this.banner) { this.banner.t -= dt; if (this.banner.t <= 0) this.banner = null; }
    // Heat shimmer on overheating 'Mechs, smoke from shut-down reactors
    for (const u of this.b.live()) {
      if (!this.b.isMech(u) || !(SIDE(u.team) === 0 || this.b.seen[0].has(u.id))) continue;
      const hf = u.heat / u.stats.heatCap;
      if (hf > 0.6 && Math.random() < dt * 6 * hf) this.fx.parts.push({ x: u.x + (Math.random() - 0.5) * 0.8, y: u.y - 0.3, vx: (Math.random() - 0.5) * 0.3, vy: -0.9, life: 0, max: 0.6, glyph: ['~', '≈', '\''], c0: '#ff8a3a', c1: '#401808' });
      if (u.shutdown && Math.random() < dt * 4) this.fx.smoke(u.x, u.y);
    }
    // lingering fires/smoke on wrecks
    if (Math.random() < 0.6 * dt * 10) {
      for (const [i] of this.b.map.wrecks) {
        if (Math.random() < 0.08) {
          const x = i % this.b.map.w, y = (i / this.b.map.w) | 0;
          if (this.b.visibleTiles[i]) { this.fx.smoke(x, y); if (Math.random() < 0.3) this.fx.fire(x, y); }
        }
      }
    }
    // process events
    this.wait -= dt;
    let guard = 0;
    while (this.wait <= 0 && this.queue.length && guard++ < 200) this.playNext();
    const idle = this.queue.length === 0 && this.anims.length === 0 && this.wait <= 0;
    if (idle && !this.b.result && !this.briefingOpen) {
      const n = this.b.advance();
      this.pull();
      this.lastActor = n.who;
      if (n.who === 'ai' && this.queue.length === 0) {
        this.aiTimer += dt * sp;
        if (this.aiTimer > 0.15) {
          this.aiTimer = 0;
          aiTakeTurn(this.b, n.unit!);
          this.pull();
        }
      } else if (n.who === 'player' && this.autoplay) {
        this.aiTimer += dt * sp;
        if (this.aiTimer > 0.15) { this.aiTimer = 0; aiTakeTurn(this.b, this.b.pending(0).find((x) => x.team === 0)!); this.pull(); }
      } else if (n.who === 'player') {
        if (!this.b.active && (!this.sel || !this.canAct(this.sel))) {
          const p = this.b.pending(0).filter((x) => x.team === 0);
          if (p.length) this.select(p[0]);
        } else if (this.b.active && this.sel !== this.b.active) this.sel = this.b.active;
      }
    }
    this.handleInput(ui);
    this.draw(ui);
    if (this.briefingOpen) this.drawBriefing(ui);
    if (this.showHelp) this.drawHelp(ui);
    if (this.inspect) this.drawInspect(ui);
    if (this.confirmWithdraw) this.drawWithdraw(ui);
    if (this.b.result && idle && !this.queue.length) this.drawResult(ui);
  }

  // ---- Input ----------------------------------------------------------------------------
  mouseTile(): number {
    const ui = app.ui;
    const mx = ui.inp.mx, my = ui.inp.my;
    if (mx < MX || mx >= MX + VW * 2 || my < MY || my >= MY + VH) return -1;
    const tx = Math.floor((mx - MX) / 2) + this.camX, ty = Math.floor(my - MY) + this.camY;
    if (tx < 0 || ty < 0 || tx >= this.b.map.w || ty >= this.b.map.h) return -1;
    return ty * this.b.map.w + tx;
  }

  handleInput(ui: UI): void {
    if (this.briefingOpen || this.showHelp || this.inspect || this.confirmWithdraw || (this.b.result && !this.queue.length)) return;
    const b = this.b;
    const m = b.map;
    if (this.uf && !this.uf.hidden && ui.click(PX, MY, PW, ROWS - MY)) this.uf.hidden = true;
    // Camera
    const panSpeed = 1;
    if (ui.key('ArrowLeft')) { this.camX -= 3 * panSpeed; this.clampCam(); }
    if (ui.key('ArrowRight')) { this.camX += 3 * panSpeed; this.clampCam(); }
    if (ui.key('ArrowUp')) { this.camY -= 3 * panSpeed; this.clampCam(); }
    if (ui.key('ArrowDown')) { this.camY += 3 * panSpeed; this.clampCam(); }
    const wh = ui.wheel(MX, MY, VW * 2, VH);
    if (wh) { if (ui.inp.held.has('Shift')) this.camX += wh * 2; else this.camY += wh * 2; this.clampCam(); }
    // Experimental terrain views on this battle's map (comparison only, read-only)
    if (ui.key('g')) this.cycleRange();
    if (ui.key('y') && !this.tuneOpen) app.push(new TerrainLab(this.b, (u) => this.glyphOf(u), this.sel));
    if (ui.key('z')) {
      this.elevMode = (this.elevMode + 1) % ELEV_MODES.length;
      try { localStorage.setItem('bt.elevView', ELEV_MODES[this.elevMode]); } catch { /* private mode */ }
      this.flashMsg = { text: `Elevation: ${ELEV_MODES[this.elevMode]} — ${ELEV_HELP[ELEV_MODES[this.elevMode]]}`, until: this.time + 4, color: C.cyan };
    }
    if (ui.key('t')) {
      this.tuneOpen = !this.tuneOpen;
      if (!this.tuneOpen) { saveTune(); track('tune', tuneDiff()); }
    }
    if (this.tuneOpen && ui.key('y')) this.replayVolley();
    // The tuning panel takes the mouse while it's open
    if (this.tuneOpen && ui.hover(TUNE_X, TUNE_Y, TUNE_W, TUNE_H)) return;
    if (ui.key('?') || ui.key('F1') || ui.key('h')) this.showHelp = true;
    if (ui.key('i')) {
      // Inspect what's under the mouse, else the target, else the selected unit
      const ht = this.mouseTile();
      const hu = ht >= 0 ? b.unitAt(ht % m.w, (ht / m.w) | 0) : undefined;
      const pick = [hu, this.target, this.sel, b.active].find((x) => x && x.alive && (SIDE(x.team) === 0 || b.seen[0].has(x.id)));
      if (pick) this.inspect = pick;
    }
    if (ui.key('+') || ui.key('=')) this.speed = Math.min(4, this.speed * 2);
    if (ui.key('-')) this.speed = Math.max(0.5, this.speed / 2);
    this.hoverTile = this.mouseTile();
    if (!this.playerTurn()) return;
    const u = this.sel;
    if (ui.key('u') && OPTS.undo) { const why = this.undoBlocked(); if (why) this.b.say(`Can't undo: ${why}`, C.dim); else this.undoMove(); }
    if (ui.key('Tab')) {
      if (!b.active) {
        const p = b.pending(0).filter((x) => x.team === 0);
        if (p.length) { const i = u ? p.indexOf(u) : -1; this.select(p[(i + 1) % p.length]); }
      }
    }
    if (ui.key('c') && u) this.centerOn(u.x, u.y);
    if (!this.canAct(u)) return;
    const canMove = !u.moved && !u.cannotMove && !u.prone && !u.shutdown && !(u.attacked && !has(u.pilot ?? undefined, 'ace'));
    // Hotkeys
    if (this.view && ui.key('Escape')) { this.view = null; return; }
    if (ui.key('Escape') || ui.inp.rclicked) {
      ui.inp.rclicked = false;
      if (this.mode === 'facing' && u.moved === 'sprint') { /* must face */ }
      else if (this.pending) this.pending = null;
      else if (this.mode !== 'move') { this.mode = 'move'; this.meleeTarget = null; }
      else if (this.calledLoc) this.calledLoc = null;
      else this.clearTargeting();
    }
    if (ui.key('j') && canMove && u.stats.jump > 0) { this.mode = this.mode === 'jump' ? 'move' : 'jump'; this.pending = null; }
    if (ui.key('m') && canMove && b.isMech(u)) { this.mode = this.mode === 'melee' ? 'move' : 'melee'; this.pending = null; this.meleeTarget = null; }
    if (ui.key('d') && canMove && b.isMech(u) && u.stats.jump > 0) { this.mode = this.mode === 'dfa' ? 'move' : 'dfa'; this.pending = null; this.meleeTarget = null; }
    for (let k = 1; k <= 9; k++) if (ui.key(String(k))) {
      const w = b.weaponsOf(u)[k - 1];
      if (w) { if (this.weaponsOff.has(w)) this.weaponsOff.delete(w); else this.weaponsOff.add(w); }
    }
    if (ui.key('f') || (ui.key('Enter') && !this.pending && (this.target || this.tStruct))) this.fire(u);
    if (ui.key('b')) this.actBrace(u);
    if (ui.key('v')) this.actVigilance(u);
    if (ui.key('r')) this.actReserve(u);
    if (ui.key('x') && b.isMech(u)) this.actEject(u);
    if (ui.key('p')) this.togglePrecision(u);
    if (ui.key('l') && has(u.pilot ?? undefined, 'sensorlock') && b.canAttack(u)) this.mode = this.mode === 'lock' ? 'move' : 'lock';
    // Space only confirms (a previewed move or a facing); ending the turn takes a deliberate [E]
    const kE = ui.key('e'), kSpace = ui.key(' ');
    if (u.shutdown && (kE || kSpace)) { this.commit(u); return; } // restarting the reactor is the whole activation
    if (kE || kSpace) {
      if (this.mode === 'facing') this.confirmFacing(u);
      else if (this.pending) this.doMove(u, this.pending.tile, this.pending.mode);
      else if (kE) { this.mode = 'facing'; this.facingDir = u.facing; }
    }
    if (this.pending && ui.key('Enter')) this.doMove(u, this.pending.tile, this.pending.mode);

    // Facing mode: mouse direction
    const ht = this.hoverTile;
    if (this.mode === 'facing') {
      if (ht >= 0) {
        const hx = ht % m.w, hy = (ht / m.w) | 0;
        if (hx !== u.x || hy !== u.y) this.facingDir = b.allowedFacing(u, dirTo(u.x, u.y, hx, hy));
      }
      if (ht >= 0 && ui.click(MX, MY, VW * 2, VH)) this.confirmFacing(u);
      return;
    }
    if (ht < 0) return;
    const hx = ht % m.w, hy = (ht / m.w) | 0;
    const hu = b.unitAt(hx, hy);
    const hs = b.structAt(hx, hy);
    if (!ui.click(MX, MY, VW * 2, VH)) return;
    // Clicking
    if (hu && hu.team === 0 && hu !== u) { if (!b.active && this.canAct(hu)) this.select(hu); else this.view = this.view === hu ? null : hu; return; }
    if (this.mode === 'lock') {
      if (hu && SIDE(hu.team) === 1 && b.detected[0].has(hu.id)) {
        if (!this.commit(u)) return;
        b.sensorLock(u, hu); this.pull(); this.endActivation(u);
      }
      return;
    }
    if (this.mode === 'melee' || this.mode === 'dfa') {
      const dfa = this.mode === 'dfa';
      if (hu && SIDE(hu.team) === 1 && this.visibleUnit(hu)) {
        const spots = b.meleeSpots(u, hu, dfa);
        if (!spots.size) { this.flashMsg = { text: `Out of reach: ${b.displayName(hu)} is ${dist(u.x, u.y, hu.x, hu.y).toFixed(1)} tiles away, ${dfa ? `jump ${u.stats.jump}` : `walk ${u.stats.walk}`}.`, until: this.time + 3 }; return; }
        if (this.meleeTarget === hu) {
          // default spot: cheapest
          let bi = -1, bc = Infinity;
          for (const [i, [c]] of spots) if (c < bc) { bc = c; bi = i; }
          this.doMelee(u, hu, bi, dfa, spots);
        } else this.meleeTarget = hu;
        return;
      }
      if (this.meleeTarget) {
        const spots = b.meleeSpots(u, this.meleeTarget, dfa);
        if (spots.has(ht)) this.doMelee(u, this.meleeTarget, ht, dfa, spots);
      }
      return;
    }
    // Enemy click: target (multi-target with shift)
    if (hu && SIDE(hu.team) === 1 && this.visibleUnit(hu)) {
      if (!b.canAttack(u)) return;
      if (ui.inp.held.has('Shift') && has(u.pilot ?? undefined, 'multitarget') && this.target && hu !== this.target) {
        // assign currently enabled weapons that can reach this new target
        const prim = this.target;
        const ws = this.selectedWeapons(u, prim).filter((w) => b.hitChance(u, hu, item(w.id)).ok);
        const targets = new Set([...this.multi.values()]);
        if (targets.size >= 2 && !targets.has(hu)) return;
        // Send over the weapons that gain the most accuracy against the new target; click a weapon row to reassign
        const gain = (w: Component) => b.hitChance(u, hu, item(w.id)).chance - b.hitChance(u, prim, item(w.id)).chance;
        ws.sort((p, q) => gain(q) - gain(p));
        for (const w of ws.slice(0, Math.max(1, Math.floor(ws.length / 2)))) this.multi.set(w, hu);
        return;
      }
      if (this.target === hu && !this.pending && !this.autoPicked) { this.fire(u); return; }
      this.autoPicked = false;
      this.target = hu; this.tStruct = null; this.multi.clear(); this.calledLoc = null; this.pending = null;
      return;
    }
    if (hs && !hs.destroyed && b.canAttack(u) && !this.pending && !this.reachHas(u, ht)) {
      if (this.tStruct === hs) { this.fire(u); return; }
      this.tStruct = hs; this.target = null;
      return;
    }
    // Movement
    if (!canMove || this.mode === 'look') return;
    const dest = this.moveDest(u, ht);
    const mode: MoveMode | null = dest?.mode ?? null;
    if (!mode) {
      if (ht !== u.y * b.map.w + u.x && (this.mode === 'move' || this.mode === 'jump')) {
        const tt = TERRAIN[b.map.terr[ht]];
        this.flashMsg = { text: tt.cost === Infinity ? `Impassable: ${tt.name}.` : b.unitAt(ht % b.map.w, (ht / b.map.w) | 0) ? 'That tile is occupied.' : this.mode === 'jump' ? `Out of jump range (${u.stats.jump}).` : `Out of reach: sprint ${u.stats.sprint}, and terrain costs extra.`, until: this.time + 2 };
      }
      return;
    }
    const to = dest!.tile;
    if (this.pending && this.pending.tile === to) this.doMove(u, to, mode);
    else this.pending = { tile: to, mode };
  }

  cycleRange(): void {
    const order = ['off', 'line', 'rim', 'fill'] as const;
    OPTS.moveRange = order[(order.indexOf(OPTS.moveRange) + 1) % order.length];
    saveOpts();
    this.flashMsg = { text: `Move range: ${RANGE_LABEL[OPTS.moveRange]}`, until: this.time + 2, color: C.cyan };
  }

  snapKey = ''; snap: { tile: number; mode: MoveMode } | null = null;
  /** Where a move to the hovered tile would go: that tile when in reach, else the nearest reachable one. */
  moveDest(u: Unit, ht: number): { tile: number; mode: MoveMode } | null {
    const b = this.b, m = b.map;
    if (ht < 0 || (this.mode !== 'move' && this.mode !== 'jump') || !this.canAct(u) || u.shutdown) return null;
    const hx = ht % m.w, hy = (ht / m.w) | 0, home = u.y * m.w + u.x;
    if (ht === home) return null;
    const r = this.getReach(u);
    if (this.mode === 'jump') { if (r.jump.has(ht)) return { tile: ht, mode: 'jump' }; }
    else if (r.walk.has(ht)) return { tile: ht, mode: 'walk' };
    else if (r.sprint.has(ht)) return { tile: ht, mode: 'sprint' };
    // Pointing at a unit means aiming or selecting, not moving
    const hu = b.unitAt(hx, hy);
    if (hu && (SIDE(hu.team) === 0 || this.visibleUnit(hu))) return null;
    const key = `${this.reachKey}|${ht}|${this.mode}`;
    if (this.snapKey === key) return this.snap;
    let best = -1, bd = 1e9, bm: MoveMode = 'walk';
    const consider = (set: Map<number, unknown>, mode: MoveMode, bias: number) => { for (const i of set.keys()) { if (i === home) continue; const dd = Math.hypot((i % m.w) - hx, ((i / m.w) | 0) - hy) + bias; if (dd < bd) { bd = dd; best = i; bm = mode; } } };
    if (this.mode === 'jump') consider(r.jump, 'jump', 0);
    else { consider(r.walk, 'walk', 0); consider(r.sprint, 'sprint', 0.01); }
    this.snapKey = key;
    this.snap = best >= 0 ? { tile: best, mode: bm } : null;
    return this.snap;
  }

  reachHas(u: Unit, t: number): boolean {
    if (!this.canAct(u)) return false;
    const r = this.getReach(u);
    return r.walk.has(t) || r.sprint.has(t) || (this.mode === 'jump' && r.jump.has(t));
  }

  doMelee(u: Unit, t: Unit, spot: number, dfa: boolean, spots: Map<number, [number, number]>): void {
    if (!this.commit(u)) return;
    const b = this.b;
    const path = spot === u.y * b.map.w + u.x ? [] : b.pathTo(u, spots, spot, dfa ? 'jump' : 'walk');
    b.melee(u, t, path, dfa);
    this.pull();
    if (u.alive) this.endActivation(u); else this.afterActivation();
  }

  confirmFacing(u: Unit): void {
    if (!this.commit(u)) return;
    this.b.setFacing(u, this.facingDir);
    this.endActivation(u);
  }

  ejectArm = false;
  dangerous(u: Unit): boolean {
    const f = u.frame;
    return f.struct.CT < f.maxStruct.CT * 0.5 || (u.pilot ? health(u.pilot) - u.pilot.injuries <= 1 : false);
  }
  actEject(u: Unit): void {
    if (!this.ejectArm) { this.ejectArm = true; return; }
    this.ejectArm = false;
    if (!this.commit(u)) return;
    this.b.eject(u);
    this.pull();
    this.afterActivation();
  }

  actBrace(u: Unit): void {
    if (!this.b.isMech(u)) return;
    // Brace again while choosing a facing: keep the current facing and end the turn, so B-B skips quickly
    if (this.mode === 'facing' && this.b.active === u) { if (this.braceKeyAt === this.time) return; this.facingDir = u.facing; this.confirmFacing(u); return; }
    if (!this.commit(u)) return;
    this.braceKeyAt = this.time;
    this.b.brace(u);
    this.mode = 'facing';
    this.facingDir = u.facing;
    this.pull();
  }
  braceKeyAt = -1;
  actVigilance(u: Unit): void {
    if (this.b.resolve[0] < this.b.resolveCost() || u.attacked) return;
    if (!this.commit(u)) return;
    this.b.vigilance(u);
    this.pull();
    this.mode = 'facing';
    this.facingDir = u.facing;
  }
  actReserve(u: Unit): void {
    if (this.b.active === u) return;
    if (this.b.reserve(u)) { this.pull(); this.afterActivation(); }
  }
  togglePrecision(u: Unit): void {
    if (!this.target || this.target.frame.kind !== 'mech') return;
    if (this.b.resolve[0] < this.b.resolveCost() && !this.calledLoc) { this.b.say('Not enough Resolve for a Precision Strike.', C.dim); this.pull(); return; }
    this.mode = this.mode === 'called' ? 'move' : 'called';
    if (this.mode !== 'called') this.calledLoc = null;
    void u;
  }

  // ---- Drawing --------------------------------------------------------------------------
  draw(ui: UI): void {
    const d = ui.d;
    this.drawMap(ui);
    this.drawTopBar(ui);
    this.drawBottom(ui);
    // While a 'Mech is being shot, the panel shows its record sheet (click to hide)
    if (this.uf && this.time > this.uf.until) this.uf = null;
    if (this.uf && !this.uf.hidden) drawUnderFire(ui, this.uf, this.time, PX, MY, PW, ROWS - MY);
    else this.drawPanel(ui);
    if (this.tuneOpen) this.drawTune(ui);
    // Frame lines
    d.vline(PX - 1 + 0, MY, ROWS - MY, C.border);
    void COLS;
  }

  /** Plays the last volley's animation again (the battle itself is unchanged). */
  replayVolley(): void {
    if (!this.lastVolley.length || this.queue.length) return;
    this.queue.push(...this.lastVolley.map((e) => Object.assign({ ...e }, { replay: true }) as BEvent));
  }

  /** Debug sliders for attack playback timing. */
  drawTune(ui: UI): void {
    const d = ui.d, x = TUNE_X, w = TUNE_W;
    let y = TUNE_Y;
    d.fill(x, y, w, TUNE_H, ' ', C.text, '#0a1016');
    d.box(x, y, w, TUNE_H, '#3a6a8a', '#0a1016');
    ui.header(x, y, w, '⚙ ATTACK TIMING · [T] closes · saved per browser', C.bg, '#2a6a8a');
    y += 2;
    for (const t of TUNE_DEFS) {
      const n = Math.round((t.max - t.min) / t.step), idx = Math.round((TUNE[t.key] - t.min) / t.step);
      const changed = Math.abs(TUNE[t.key] - t.def) > 1e-9;
      d.text(x + 2, y, t.label, changed ? C.bright : C.text, '#0a1016', 33);
      const v = ui.slider(x + 36, y, 16, idx, 0, n, changed ? '#f0a830' : '#3a9ac0');
      if (v !== idx) TUNE[t.key] = +(t.min + v * t.step).toFixed(3);
      const val = t.unit === 's' ? `${TUNE[t.key].toFixed(2)}s` : `${TUNE[t.key].toFixed(2)}×`;
      d.text(x + 53, y, val.padStart(6), changed ? '#f0a830' : C.dim, '#0a1016');
      if (ui.click(x + 2, y, 33, 1)) TUNE[t.key] = t.def; // click a label to reset that one
      y += 2;
    }
    d.text(x + 2, y, 'Click a label to reset it. Game speed [+]/[−] scales all.', C.faint, '#0a1016', w - 4);
    y += 2;
    if (ui.button(x + 2, y, 'Replay last volley', { key: 'y', disabled: !this.lastVolley.length || this.queue.length > 0 })) this.replayVolley();
    if (ui.button(x + 26, y, 'Reset all', { key: '0' })) resetTune();
    if (ui.button(x + 40, y, "Reviewer's preset", { key: '9' })) applyPreset(REVIEWER_PRESET);
    y += 2;
    if (ui.button(x + 32, y, `Move range [G]: ${RANGE_LABEL[OPTS.moveRange]}`, { style: 'plain', fg: OPTS.moveRange !== 'off' ? C.green : C.dim, tip: 'How the walk (blue) and sprint (gold) zones are shown besides the path to the cursor. OFF: path only. LINE: a ruled outline along each zone edge. RIM: edge tiles tinted. FILL: whole zone tinted. [G] cycles.' })) this.cycleRange();
    if (ui.button(x + 2, y + 2, `Opening camera shot: ${OPTS.opening ? 'ON' : 'OFF'}`, { style: 'plain', fg: OPTS.opening ? C.green : C.dim, tip: 'As a mission opens, the camera descends onto your drop zone in 3D and settles into the map (any key skips). Hold [Q] at any time to see the map in 3D.' })) { OPTS.opening = !OPTS.opening; saveOpts(); }
    if (ui.button(x + 2, y, `Undo move [U]: ${OPTS.undo ? 'ON' : 'OFF'}`, { style: 'plain', fg: OPTS.undo ? C.green : C.dim, tip: 'Take back your last move (and the facing you ended on) as long as you have not fired and nothing new came into view. Only while it is still your turn.' })) { OPTS.undo = !OPTS.undo; saveOpts(); }
  }

  /** Folds repeated volleys of the same weapon at the same target into one log line. */
  mergeLog(text: string): boolean {
    const RE = /^(.+?): (?:(\d+)× )?(.+?) → (.+?) (\d+)\/(\d+) hit(?: \((.*)\))?$/;
    const prev = this.logLines[this.logLines.length - 1];
    // A quiet round leaves no trace: its divider gives way to the next one
    if (prev && prev.text.startsWith('── Round') && text.startsWith('── Round')) { prev.text = text; return true; }
    const a = prev && RE.exec(prev.text), b = RE.exec(text);
    if (!a || !b || a[1] !== b[1] || a[3] !== b[3] || a[4] !== b[4]) return false;
    const n = (+(a[2] ?? 1)) + 1;
    const hits = +a[5] + +b[5], shots = +a[6] + +b[6];
    const locs = new Map<string, number>();
    for (const part of [a[7], b[7]]) {
      if (!part) continue;
      for (const seg of part.split(', ')) {
        const m = /^(.*?) ?(\d+)$/.exec(seg);
        if (m) locs.set(m[1], (locs.get(m[1]) ?? 0) + +m[2]);
      }
    }
    const ls = [...locs.entries()].map(([l, d]) => (l ? `${l} ${d}` : `${d}`)).join(', ');
    prev.text = `${a[1]}: ${n}× ${a[3]} → ${a[4]} ${hits}/${shots} hit${ls ? ` (${ls})` : ''}`;
    return true;
  }

  tileColors(i: number, x: number, y: number): { ch: string; fg: string; bg: string } {
    const b = this.b, m = b.map;
    const B = BIOME_INFO[m.biome];
    // A structure destroyed by a volley still on screen keeps standing until its 'structure' event plays
    const ghost = this.structGhost.get(i);
    const t = ghost ? ghost.terr : m.terr[i];
    const sidAt = (j: number) => this.structGhost.get(j)?.sid ?? m.struct[j];
    const mode = ELEV_MODES[this.elevMode];
    if ((mode === 'Blocks' || mode === 'Topo') && t !== 'building' && t !== 'wall') {
      const c = mode === 'Blocks' ? blockCell(m, x, y) : topoCell(m, x, y);
      if (t === 'water' || t === 'deep') { const wave = Math.sin(this.time * 1.6 + x * 0.7 + y * 0.45) * 0.5 + 0.5; if (c.ch === '≈' || c.ch === '~') c.ch = wave > 0.6 ? '≈' : '~'; }
      if (m.scorch[i] > 0) c.bg = lerp(c.bg, '#0a0806', 0.5 * m.scorch[i]);
      const wr = m.wrecks.get(i) && !this.ghostAt(i) ? m.wrecks.get(i) : undefined;
      if (wr) { c.ch = wr; c.fg = '#8a7060'; }
      return c;
    }
    const e = m.elev[i];
    const s = m.shade[i];
    const hs = m.hill[i];
    // Elevation reads as distinct brightness bands, softened by hillshade
    let bg = scale(B.ground[e], (1.05 + e * 0.14 + s * 0.05) * (1 + hs * 0.26));
    let fg = lerp(bg, scale(B.groundFg, 1 + e * 0.1), 0.28);
    let ch = m.glyph[i];
    // Sparse ground texture: a faint grid dot on most tiles, occasional detail
    const calm = m.biome === 'martian' || m.biome === 'badlands' || m.biome === 'lunar' || m.biome === 'desert';
    if (t === 'plain') ch = calm ? (((x * 7 + y * 13) % 3 === 0) ? '·' : ' ') : ((x * 7 + y * 13) % 5 === 0 && ch !== '.') ? ch : '·';
    if (t === 'rough' && calm && ch !== '◦' && (x * 5 + y * 11) % 3 !== 0) ch = ' ';
    // Crater rims read as a raised, sunlit lip rather than a row of glyphs
    if (ch === '◦') { ch = (x + y) % 2 ? '∙' : ' '; bg = scale(bg, 1.38); fg = lerp(bg, '#ffffff', 0.25); }
    if (t === 'plain' && m.biome === 'desert') { const band = Math.sin(x * 0.5 + y * 0.9 + s * 3); if (band > 0.82) { ch = '~'; fg = lerp(bg, '#d8a860', 0.35); } }
    const tt = this.time;
    switch (t) {
      case 'lforest': fg = lerp(B.forest[0], B.forest[1], s * 0.6); bg = lerp(bg, scale(B.forestBg, 1.6), 0.75); break;
      case 'hforest': fg = lerp(B.forest[1], '#c8f0c0', 0.15 + s * 0.15); bg = lerp(scale(B.forestBg, 1.1), '#000', 0.1); break;
      case 'water': case 'deep': {
        const wave = Math.sin(tt * 1.6 + x * 0.7 + y * 0.45) * 0.5 + 0.5;
        bg = scale(B.water[1], t === 'deep' ? 0.85 : 1.35 + wave * 0.1);
        fg = lerp(scale(B.water[0], 0.7), B.water[0], wave);
        ch = wave > 0.75 ? '≈' : t === 'deep' ? '≈' : '~';
        break;
      }
      case 'rock': fg = lerp(scale(B.rock, 1.25), '#ffffff', 0.12 + s * 0.15); bg = lerp(scale(B.ground[Math.min(3, e + 1)], 0.42), '#0c0c10', 0.35); break; // dark stone so walls read against the floor
      case 'road': fg = scale(B.road, 1.15); bg = lerp(bg, scale(B.road, 0.45), 0.75); ch = '·'; break;
      case 'building': case 'wall': {
        const sid = sidAt(i), st = m.structures[sid];
        const obj = st?.objective;
        // Box-draw the outline by connecting to neighbouring tiles of the same structure
        const same = (dx: number, dy: number) => { const xx = x + dx, yy = y + dy; return xx >= 0 && yy >= 0 && xx < m.w && yy < m.h && sidAt(yy * m.w + xx) === sid && sid >= 0; };
        const wallN = (dx: number, dy: number) => { const xx = x + dx, yy = y + dy, j = yy * m.w + xx; return xx >= 0 && yy >= 0 && xx < m.w && yy < m.h && (this.structGhost.get(j)?.terr ?? m.terr[j]) === 'wall'; };
        const nb = t === 'wall' ? wallN : same;
        const u2 = nb(0, -1), d2 = nb(0, 1), l2 = nb(-1, 0), r2 = nb(1, 0);
        const dbl = !!obj;
        const key = `${u2 ? 1 : 0}${d2 ? 1 : 0}${l2 ? 1 : 0}${r2 ? 1 : 0}`;
        const S: Record<string, string> = { '0000': '□', '1100': '│', '0011': '─', '0101': '┌', '0110': '┐', '1001': '└', '1010': '┘', '1101': '├', '1110': '┤', '0111': '┬', '1011': '┴', '1111': '┼', '1000': '│', '0100': '│', '0010': '─', '0001': '─' };
        const D: Record<string, string> = { '0000': '■', '1100': '║', '0011': '═', '0101': '╔', '0110': '╗', '1001': '╚', '1010': '╝', '1101': '╠', '1110': '╣', '0111': '╦', '1011': '╩', '1111': '▓', '1000': '║', '0100': '║', '0010': '═', '0001': '═' };
        ch = (dbl ? D : S)[key] ?? '■';
        if (st?.name === 'Wrecked DropShip') {
          // A gunmetal hull: solid plating at the edges, buckled interior, glowing breaches
          const inner = u2 && d2 && l2 && r2;
          ch = inner ? ((x * 3 + y) % 4 === 0 ? '▓' : '▒') : '█';
          fg = inner ? '#5a5e64' : '#7a7e84';
          bg = '#1e2024';
          if (inner && (x * 7 + y * 5) % 9 === 0) fg = lerp('#ff7a30', '#5a5e64', 0.5 + 0.5 * Math.sin(tt * 2 + x));
          break;
        }
        const frac = ghost ? 0.2 : st ? Math.max(0, st.hp) / st.maxHp : 1;
        fg = obj ? (SIDE(st.team) === 0 ? '#6fd8ff' : '#ff7a58') : t === 'wall' ? '#c0c0b4' : '#b0b0a8';
        bg = obj ? (SIDE(st.team) === 0 ? '#0e2a3a' : '#3a1610') : t === 'wall' ? '#24262a' : '#2e3034';
        if (frac < 0.66) fg = lerp(fg, '#6a4a3a', 0.35);
        if (frac < 0.33) { fg = lerp(fg, '#ff6a2a', 0.4 + 0.3 * Math.sin(tt * 5 + x)); }
        break;
      }
      case 'rubble': fg = '#7a6e5e'; bg = lerp(bg, '#1a1612', 0.5); break;
      case 'chasm': {
        // A black gash; the lip on the far side catches the light
        bg = scale(B.ground[0], 0.28);
        fg = scale(B.groundFg, 0.55);
        const lipN = y > 0 && m.terr[i - m.w] !== 'chasm';
        ch = lipN ? '▀' : (x * 7 + y * 3) % 6 === 0 ? '·' : ' ';
        if (lipN) fg = scale(B.ground[Math.min(3, m.elev[i - m.w])], 0.9);
        break;
      }
      case 'rough': fg = lerp(bg, scale(B.groundFg, 1.35), 0.75); bg = scale(bg, 0.88); break;
    }
    const ground = t === 'plain' || t === 'rough' || t === 'road';
    const at = (dx: number, dy: number) => { const xx = x + dx, yy = y + dy; return xx >= 0 && yy >= 0 && xx < m.w && yy < m.h ? m.elev[yy * m.w + xx] : e; };
    if (mode === 'Shading' && ground) {
      // Contour ledges where the ground drops away to the south or west
      if (at(0, 1) < e) { ch = '▁'; fg = lerp(bg, '#000000', 0.55); }
      else if (at(-1, 0) < e) { ch = '▏'; fg = lerp(bg, '#000000', 0.45); }
    } else if (mode === 'Numbers' && ground) {
      // Digits on the edge of each height band and on a sparse grid inside it, so the map stays legible
      const edge = [at(0, 1), at(0, -1), at(-1, 0), at(1, 0)].some((n) => n !== e);
      ch = edge || (x % 3 === 0 && y % 2 === 0) ? String(e) : ' ';
      fg = ['#7a8a96', '#9ad0a0', '#f0d060', '#ff9050'][e];
    }
    // Cliffs: a drop of two levels or more to walkable ground can't be walked, only jumped
    if (ground && mode !== 'Numbers') {
      const walkable = (dx: number, dy: number) => { const xx = x + dx, yy = y + dy; return xx >= 0 && yy >= 0 && xx < m.w && yy < m.h && isFinite(TERRAIN[m.terr[yy * m.w + xx]].cost); };
      const cliff = ([[0, 1], [0, -1], [-1, 0], [1, 0]] as const).findIndex(([dx, dy]) => e - at(dx, dy) >= 2 && walkable(dx, dy));
      if (cliff >= 0) {
        ch = ['▄', '▀', '▌', '▐'][cliff];
        fg = cliff === 0 || cliff === 2 ? lerp(bg, '#000000', 0.62) : lerp(bg, '#ffffff', 0.2);
      }
    }
    if (m.scorch[i] > 0 && !ghost) bg = lerp(bg, '#0a0806', 0.5 * m.scorch[i]);
    const wr = m.wrecks.get(i) && !this.ghostAt(i) ? m.wrecks.get(i) : undefined;
    if (wr) { ch = wr; fg = '#8a7060'; }
    return { ch, fg, bg };
  }

  // Perspective view: a slow establishing shot as the mission opens, and a peek while [Q] is held
  peek = 0;
  opening: { t0: number; x: number; y: number } | null = null;
  openingDone = false;
  drawPerspective(ui: UI, dt: number): void {
    const b = this.b, d = ui.d, m = b.map;
    if (!this.openingDone && !this.briefingOpen && !this.autoplay && OPTS.opening) {
      this.openingDone = true;
      const mine = b.units.filter((u) => u.alive && u.deployed && SIDE(u.team) === 0);
      if (mine.length) this.opening = { t0: this.time, x: mine.reduce((a, u) => a + u.x, 0) / mine.length, y: mine.reduce((a, u) => a + u.y, 0) / mine.length };
    }
    // Any key or click skips the opening shot
    if (this.opening && this.time - this.opening.t0 > 0.3 && (ui.inp.clicked || ui.inp.keys.some((k) => !k.used))) this.opening = null;
    const held = ui.inp.held.has('q') && !this.briefingOpen && !b.result;
    this.peek = Math.max(0, Math.min(1, this.peek + (held ? dt / 0.35 : -dt / 0.3)));
    let amt = 0, strength = 0, vx = 0, vy = 0;
    if (this.opening) {
      const k = (this.time - this.opening.t0) / 3.6;
      if (k >= 1) this.opening = null;
      else {
        // The camera starts high over the drop zone and descends; the last stretch dissolves into the flat map
        const e = 1 - k;
        strength = 0.012 + 0.07 * e * e;
        amt = Math.min(1, e / 0.3);
        vx = this.opening.x; vy = this.opening.y;
      }
    }
    if (!amt && this.peek > 0) {
      const f = this.sel ?? b.units.find((u) => u.alive && u.deployed && SIDE(u.team) === 0);
      const e = this.peek * this.peek * (3 - 2 * this.peek);
      strength = 0.045 * e; amt = Math.min(1, this.peek * 2.2);
      vx = f ? f.x : this.camX + VW / 2; vy = f ? f.y : this.camY + VH / 2;
    }
    if (amt <= 0) return;
    // Keep the flat frame, paint the 3D one over it, then let the flat frame back through a dither as amt falls
    const keep: { i: number; ch: string; fg: string; bg: string; fl: number; mk: number; mkc: string; ed: number; edc: string }[] = [];
    if (amt < 1) for (let y = MY; y < MY + VH; y++) for (let x = MX; x < MX + VW * 2; x += 2) {
      const h = ((x * 73856093) ^ (y * 19349663)) >>> 0;
      if ((h % 1000) / 1000 < amt) continue;
      for (const i of [y * COLS + x, y * COLS + x + 1]) keep.push({ i, ch: d.ch[i], fg: d.fg[i], bg: d.bg[i], fl: d.fl[i], mk: d.mk[i], mkc: d.mkc[i], ed: d.ed[i], edc: d.edc[i] });
    }
    const units = b.units.filter((u) => u.alive && u.deployed && !u.fled && (SIDE(u.team) === 0 || this.visibleUnit(u)))
      .map((u) => ({ x: u.x, y: u.y, glyph: this.glyphOf(u), fg: '#f0f6ff', bg: u === this.sel ? '#2a6aa8' : SIDE(u.team) === 0 ? '#1a4a7a' : '#8a2a1a' }));
    // Fog keeps its hold: unseen ground is drawn darker
    const shade = (x: number, y: number, c: string) => (b.visibleTiles[y * m.w + x] ? c : scale(c, 0.6));
    paint3d(d, m, { mx: MX, my: MY, vw: VW, vh: VH, camX: this.camX, camY: this.camY }, perspective(vx - this.camX + 0.5, vy - this.camY + 0.5, strength), 0.15, units, shade);
    for (const k of keep) { d.ch[k.i] = k.ch; d.fg[k.i] = k.fg; d.bg[k.i] = k.bg; d.fl[k.i] = k.fl; d.mk[k.i] = k.mk; d.mkc[k.i] = k.mkc; d.ed[k.i] = k.ed; d.edc[k.i] = k.edc; }
  }

  drawMap(ui: UI): void {
    const d = ui.d, b = this.b, m = b.map;
    const lights = this.fx.lights();
    // At night every friendly 'Mech carries its own floodlights
    if (m.night) for (const pu of b.units) if (pu.alive && pu.deployed && !pu.fled && SIDE(pu.team) === 0) lights.push({ x: pu.x, y: pu.y, r: 4.5, color: '#c8d0d8', intensity: 0.16 });
    const ambient = m.night ? 0.62 : 1;
    const u = this.sel;
    const act = this.playerTurn() && this.canAct(u);
    const reach = act && u && !u.shutdown ? this.getReach(u) : null;
    const pathTiles = new Set<number>();
    this.preview = null;
    let pendingTile = -1, pendingMode: MoveMode | null = null;
    const ht = this.hoverTile;
    if (act && u && reach) {
      // Off-range hovers snap to the nearest reachable tile, so waving the cursor shows the options without a range fill
      const dest = this.pending ?? this.moveDest(u, ht);
      const tile = dest?.tile ?? -1, mode: MoveMode | null = dest?.mode ?? null;
      if (tile >= 0 && mode) {
        pendingTile = tile; pendingMode = mode;
        const mp = mode === 'walk' ? reach.walk : mode === 'sprint' ? reach.sprint : reach.jump;
        const path = b.pathTo(u, mp, tile, mode);
        if (mode === 'jump') {
          const [x0, y0] = path[0], [x1, y1] = path[1];
          const n = Math.ceil(dist(x0, y0, x1, y1) * 2);
          for (let k = 1; k < n; k++) pathTiles.add(Math.round(y0 + (y1 - y0) * k / n) * m.w + Math.round(x0 + (x1 - x0) * k / n));
        } else for (const [px, py] of path.slice(1)) pathTiles.add(py * m.w + px);
        const steps = mode === 'jump' ? Math.round(dist(u.x, u.y, tile % m.w, (tile / m.w) | 0)) : path.length - 1;
        this.preview = { tile, mode, steps, pips: b.pipsFor(u, mode, steps) };
      }
    }
    // Melee spots
    let meleeSpots: Map<number, [number, number]> | null = null;
    if (act && u && (this.mode === 'melee' || this.mode === 'dfa') && this.meleeTarget) meleeSpots = b.meleeSpots(u, this.meleeTarget, this.mode === 'dfa');
    // Targetability from pending destination
    const destFrom = pendingTile >= 0 && u ? { x: pendingTile % m.w, y: (pendingTile / m.w) | 0, moved: pendingMode } : u ? { x: u.x, y: u.y, moved: u.moved } : null;
    this.plan = pendingTile >= 0 && u && pendingMode !== 'sprint' ? destFrom : null;

    const facingU = act && u && this.mode === 'facing' ? u : null;
    const markers = this.goalMarkers();
    const best = act && u && reach && this.target && (this.mode === 'move' || this.mode === 'jump') ? this.bestSpots(u, this.target, reach) : null;
    const shakeX = this.fx.shake > 0 ? Math.round((Math.random() - 0.5) * this.fx.shake * 2) : 0;
    for (let vy = 0; vy < VH; vy++) {
      for (let vx = 0; vx < VW; vx++) {
        const x = vx + this.camX + shakeX, y = vy + this.camY;
        const sx = MX + vx * 2, sy = MY + vy;
        if (x < 0 || y < 0 || x >= m.w || y >= m.h) { d.wide(sx, sy, ' ', '#000', '#000'); continue; }
        const i = y * m.w + x;
        let { ch, fg, bg } = this.tileColors(i, x, y);
        // lighting
        const vis = b.visibleTiles[i];
        let lr = ambient, lg = ambient, lb = ambient * (m.night ? 1.15 : 1);
        if (lights.length) { const L = lightAt(lights, x, y); lr += L[0] * 1.3; lg += L[1] * 1.3; lb += L[2] * 1.3; }
        if (!vis) {
          const k = m.night ? 0.72 : 0.62; lr *= k; lg *= k; lb *= k * (m.night ? 1.18 : 1.1);
          // Walls, rock and chasms keep their colour and glyph brightness in fog so the layout stays readable on dense maps
          const solid = m.terr[i] === 'rock' || m.terr[i] === 'building' || m.terr[i] === 'wall' || m.terr[i] === 'chasm';
          if (solid) {
            const lift = 0.92 / k;
            fg = light(desaturate(fg, m.night ? 0.2 : 0.08), lr * lift, lg * lift, lb * lift);
            bg = light(scale(bg, m.terr[i] === 'chasm' ? 0.7 : 0.8), lr, lg, lb);
          } else {
            fg = light(desaturate(fg, m.night ? 0.5 : 0.35), lr, lg, lb);
            bg = light(bg, lr, lg, lb);
          }
        } else {
          fg = light(fg, lr, lg, lb);
          bg = light(bg, lr, lg, lb);
        }
        // overlays
        let edgeMask = 0, edgeCol = '';
        if (reach && act && OPTS.moveRange !== 'off' && (this.mode === 'move' || this.mode === 'jump')) {
          // Zones: walk (blue) and sprint (gold), or jump (green). 'line' rules a contour along each zone's edge,
          // 'rim' tints only the edge tiles, 'fill' tints the whole zone
          const jump = this.mode === 'jump';
          const zone = (j: number) => (jump ? (reach.jump.has(j) ? 3 : 0) : reach.walk.has(j) ? 1 : reach.sprint.has(j) ? 2 : 0);
          const home = u!.y * m.w + u!.x;
          // Tiles under units are holes in the reach, not edges: they count as inside whichever zone asks
          const zAt = (xx: number, yy: number) => (xx < 0 || yy < 0 || xx >= m.w || yy >= m.h ? 0 : yy * m.w + xx === home ? 1 : zone(yy * m.w + xx) || (b.unitAt(xx, yy) ? -1 : 0));
          const z = i === home ? 0 : zone(i);
          if (z) {
            const col = z === 1 ? '#5aa8ff' : z === 2 ? '#e8b838' : '#5ad88a';
            // An edge tile has a 4-neighbour outside its own zone (walk tiles count sprint as outside)
            const out = (dx: number, dy: number) => { const n = zAt(x + dx, y + dy); return n >= 0 && (z === 2 ? n === 0 : n !== z); };
            const edge = out(0, -1) || out(0, 1) || out(-1, 0) || out(1, 0);
            if (OPTS.moveRange === 'fill') {
              const k = Math.min(1, lum(bg) / 70);
              bg = lerp(z === 1 ? '#1c3c6c' : z === 2 ? '#4a3c14' : '#14402a', col, 0.2 + 0.25 * k + (edge ? 0.15 : 0));
            } else if (edge && OPTS.moveRange === 'rim') bg = lerp(bg, col, 0.42);
            else if (edge && OPTS.moveRange === 'line') {
              // A thin border on each side of the tile that faces out of its zone
              edgeMask = (out(0, -1) ? 1 : 0) | (out(0, 1) ? 2 : 0) | (out(-1, 0) ? 4 : 0) | (out(1, 0) ? 8 : 0);
              edgeCol = col;
            }
          }
        }
        if (facingU && Math.max(Math.abs(x - facingU.x), Math.abs(y - facingU.y)) <= 6 && (x !== facingU.x || y !== facingU.y)) {
          const arc = attackArc({ x: facingU.x, y: facingU.y, facing: this.facingDir }, x, y);
          const fade = 1 - dist(x, y, facingU.x, facingU.y) / 8;
          if (arc === 'front') bg = lerp(bg, '#ffb030', 0.45 * fade + 0.1); else if (arc === 'rear') bg = lerp(bg, '#ff3020', 0.5 * fade + 0.1);
        }
        const bs = best?.get(i);
        if (bs) { bg = lerp(bg, '#f0c040', 0.38 + 0.08 * Math.sin(this.time * 4)); if (!b.unitAt(x, y) && i !== pendingTile) { ch = String(bs.rank); fg = '#fff4c0'; } }
        const mk = markers.get(i);
        if (mk) { bg = lerp(bg, mk.color, 0.3 + 0.1 * Math.sin(this.time * 3)); if (mk.force || ch === '·' || ch === '.') { ch = mk.glyph; fg = mk.force ? lerp(mk.color, '#ffffff', 0.3 + 0.3 * Math.sin(this.time * 4)) : mk.color; } }
        if (meleeSpots?.has(i)) bg = lerp(bg, '#c06a2a', 0.45 + 0.1 * Math.sin(this.time * 6));
        // The trail stays blue while it is still within walking distance and turns gold only where it runs into sprint range
        if (pathTiles.has(i)) { const pc = pendingMode === 'jump' ? '#50d880' : pendingMode === 'sprint' && !reach?.walk.has(i) ? '#e0b030' : '#4a9aff'; bg = lerp(bg, pc, 0.45); if (!b.unitAt(x, y) && i !== pendingTile) { ch = '•'; fg = lerp(pc, '#ffffff', 0.6); } }
        if (i === ht) bg = lerp(bg, '#ffffff', 0.18);
        if (this.showHeights) bg = lerp(bg, ['#1a3a6a', '#2a7a4a', '#b0a030', '#c0502a'][m.elev[i]], 0.55);
        // particles that tint bg (smoke)
        d.wide(sx, sy, ch, fg, bg);
        if (edgeMask) d.edge(sx, sy, edgeMask, edgeCol);
      }
    }
    // Death marks (scorch flash)
    // Particles
    this.drawParticles(d);
    // Units
    const tgtOk = new Set<number>();
    if (act && u && destFrom && b.canAttack(u) && pendingMode !== 'sprint') {
      for (const e of b.enemiesOf(u)) {
        if (!b.seen[0].has(e.id) && !(destFrom.x !== u.x || destFrom.y !== u.y)) continue;
        if (b.weaponsOf(u).some((w) => b.hitChance(u, e, item(w.id), destFrom, undefined, false).ok)) tgtOk.add(e.id);
      }
    }
    for (const un of b.units) {
      if (!un.deployed) continue;
      if (!un.alive && !this.ghosts.has(un.id)) continue;
      if (un.fled && !this.ghosts.has(un.id)) continue;
      const [fx, fy] = this.posOf(un);
      const x = Math.round(fx), y = Math.round(fy);
      if (x < this.camX || y < this.camY || x >= this.camX + VW || y >= this.camY + VH) continue;
      const sx = MX + (x - this.camX) * 2, sy = MY + (y - this.camY);
      const side = SIDE(un.team);
      const seen = side === 0 || b.seen[0].has(un.id) || this.animPos.has(un.id) || (this.ghosts.has(un.id) && this.wasSeen.has(un.id));
      const blip = !seen && b.detected[0].has(un.id);
      if (!seen && !blip) continue;
      if (blip) {
        const pulse = 0.6 + 0.4 * Math.sin(this.time * 3 + un.id);
        d.wide(sx, sy, '?', lerp('#401010', '#e05030', pulse), '#1a0806');
        continue;
      }
      // Your 'Mechs wear their pilot's colour, so the map tag matches the pilot icon everywhere else
      const col = un.team === 0 ? (un.pilot?.color ?? C.player) : un.team === 2 ? C.ally : C.enemy;
      let bg = un.team === 0 ? '#0e3a58' : un.team === 2 ? '#18401a' : '#5a1409';
      let fg = col;
      if (un === this.sel) { bg = lerp(bg, '#3a8ab0', 0.5 + 0.2 * Math.sin(this.time * 5)); fg = '#ffffff'; }
      if (un === this.target || [...this.multi.values()].includes(un)) bg = lerp(bg, '#c04020', 0.55 + 0.25 * Math.sin(this.time * 6));
      else if (tgtOk.has(un.id)) bg = lerp(bg, '#a03020', 0.35);
      if (this.mode === 'facing' && u && side === 1 && dist(u.x, u.y, un.x, un.y) < 16 && attackArc({ x: u.x, y: u.y, facing: this.facingDir }, un.x, un.y) === 'rear') { bg = lerp(bg, '#ff2010', 0.5 + 0.3 * Math.sin(this.time * 8)); }
      if (un === this.meleeTarget) bg = lerp(bg, '#e08030', 0.6);
      if (un.acted && un.alive && side === 0) fg = lerp(fg, '#405060', 0.4);
      if (un.shutdown) fg = lerp(fg, '#303030', 0.5);
      else if (un.frame.kind === 'mech' && un.heat >= un.stats.heatCap * 0.75) fg = lerp(fg, '#ff7a2a', 0.5 + 0.5 * Math.sin(this.time * 7));
      let glyph = this.glyphOf(un);
      if (un.prone) bg = lerp(bg, '#8a7010', 0.5);
      const hf = this.hitFlash.get(un.id);
      if (hf !== undefined && this.time - hf < 0.18) { bg = lerp(bg, '#ffffff', 0.55); fg = '#ffffff'; }
      if (un.tag === 'target') fg = lerp(fg, '#ffd050', 0.5 + 0.5 * Math.sin(this.time * 4));
      const facing = un.frame.kind === 'turret' ? -1 : (un === this.sel && this.mode === 'facing') ? this.facingDir : un.facing;
      d.wide(sx, sy, glyph, fg, bg, facing, un.team === 0 ? '#bfe8ff' : '#ffc0b0');
      // The assassination target wears a gold halo so it can't be lost in a crowd
      // MOCKUP: the cargo carrier wears a cyan (ours) or gold (theirs) ring and a ◆ beside its glyph
      if (m.cargo && m.cargo.carrier === un.id) {
        const cc = SIDE(un.team) === 0 ? '#4ad4e8' : '#ffd050';
        const a = 0.3 + 0.12 * Math.sin(this.time * 4);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const cx = sx + dx * 2, cy = sy + dy;
          if (cx < MX || cy < MY || cx >= MX + VW * 2 || cy >= MY + VH) continue;
          for (const k of [0, 1]) { const i = cy * COLS + cx + k; d.bg[i] = lerp(d.bg[i], cc, a); }
        }
        if (sx + 2 < MX + VW * 2 && sy - 1 >= MY) d.text(sx + 2, sy - 1, '◆', cc);
      }
      if (un.tag === 'target') {
        const a = 0.36 + 0.12 * Math.sin(this.time * 4);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const cx = sx + dx * 2, cy = sy + dy;
          if (cx < MX || cy < MY || cx >= MX + VW * 2 || cy >= MY + VH) continue;
          for (const k of [0, 1]) { const i = cy * COLS + cx + k; d.bg[i] = lerp(d.bg[i], '#ffd050', a); }
        }
      }
    }
    if (best && ht >= 0 && best.has(ht)) { const e = best.get(ht)!; ui.setTip([`Firing spot #${e.rank} on ${this.glyphOf(this.target!)}`, `~${Math.round(e.ev)} expected damage from here with the selected weapons${e.mode === 'jump' ? ' (jumping costs heat)' : ''}. The gold squares are the three best spots in reach.`]); }
    // Line of fire to the hovered enemy
    if (act && u && ht >= 0) {
      const hx = ht % m.w, hy = (ht / m.w) | 0;
      const he = b.unitAt(hx, hy);
      if (he && SIDE(he.team) === 1 && b.seen[0].has(he.id) && destFrom) {
        const ws = b.weaponsOf(u);
        let best = 0, anyOk = false, indirect = false;
        for (const w of ws) { const hc = b.hitChance(u, he, item(w.id), destFrom); if (hc.ok) { anyOk = true; best = Math.max(best, hc.chance); indirect = indirect || hc.indirect; } }
        const col = !anyOk ? '#5a5a5a' : indirect ? '#b27ae8' : healthColor(best / 100);
        const n = Math.ceil(dist(destFrom.x, destFrom.y, hx, hy) * 2);
        for (let k = 2; k < n - 1; k++) {
          const tx = Math.round(destFrom.x + ((hx - destFrom.x) * k) / n), ty = Math.round(destFrom.y + ((hy - destFrom.y) * k) / n);
          if (tx < this.camX || ty < this.camY || tx >= this.camX + VW || ty >= this.camY + VH || b.unitAt(tx, ty)) continue;
          const sx = MX + (tx - this.camX) * 2, sy = MY + (ty - this.camY);
          if (k % 2 === 0) d.wide(sx, sy, '·', col, d.getBg(sx, sy));
        }
      }
    }
    // Pending destination ghost + facing
    if (act && u && pendingTile >= 0) {
      const x = pendingTile % m.w, y = (pendingTile / m.w) | 0;
      if (x >= this.camX && y >= this.camY && x < this.camX + VW && y < this.camY + VH) {
        const sx = MX + (x - this.camX) * 2, sy = MY + (y - this.camY);
        const [px, py] = [...pathTiles].length ? [u.x, u.y] : [u.x, u.y];
        void px; void py;
        d.wide(sx, sy, this.glyphOf(u), '#e8f4ff', pendingMode === 'sprint' ? '#7a6418' : pendingMode === 'jump' ? '#1e6a3c' : '#1a4a7a', -1);
      }
    }
    // Floaters
    const occ: [number, number, number][] = [];
    // Floaters never sit on top of a visible unit
    for (const u of b.units) if (u.alive && u.deployed && !u.fled && (SIDE(u.team) === 0 || this.visibleUnit(u))) occ.push([MY + u.y - this.camY, MX + (u.x - this.camX) * 2, MX + (u.x - this.camX) * 2 + 2]);
    for (const f of this.b.result ? [] : this.fx.floats) {
      if (f.delay && f.delay > 0) continue;
      const k = f.life / f.max;
      const x = f.x, y = f.y - k * (f.big ? 2.2 : 1.6) - 0.6;
      let sy = MY + Math.round(y - this.camY);
      const len = [...f.text].length;
      const sx = Math.max(MX, Math.min(MX + VW * 2 - len, MX + Math.round((x - this.camX) * 2 + 1 - len / 2)));
      // Bump up until this label doesn't overlap another on the same row
      for (let tries = 0; tries < 8 && occ.some(([ry, a, bb]) => ry === sy && sx < bb + 1 && sx + len > a - 1); tries++) sy--;
      occ.push([sy, sx, sx + len]);
      if (sy < MY || sy >= MY + VH) continue;
      const col = k > 0.8 ? lerp(f.color, '#303030', (k - 0.8) / 0.2) : f.color;
      for (let c = 0; c < len; c++) {
        const cx = sx + c;
        if (cx < MX || cx >= MX + VW * 2) continue;
        d.set(cx, sy, f.text[c], col, lerp(d.getBg(cx, sy), '#000000', 0.72), f.big);
      }
    }
    // Targeting line while a volley winds up
    if (this.aim && this.time < this.aim.until) {
      const A = this.aim, k = Math.min(1, (this.time - A.t0) / Math.max(0.01, A.until - A.t0) * 1.4);
      const steps = Math.ceil(Math.hypot(A.tx - A.ax, A.ty - A.ay));
      for (let i = 1; i < steps * k; i++) {
        const x = Math.round(A.ax + ((A.tx - A.ax) * i) / steps), y = Math.round(A.ay + ((A.ty - A.ay) * i) / steps);
        const sx = MX + (x - this.camX) * 2, sy = MY + (y - this.camY);
        if (sx < MX || sy < MY || sx >= MX + VW * 2 - 1 || sy >= MY + VH || (x === A.tx && y === A.ty) || this.b.unitAt(x, y)) continue;
        d.set(sx, sy, i % 2 ? '·' : ' ', '#ff6a4a');
        d.set(sx + 1, sy, i % 2 ? ' ' : '·', '#ff6a4a');
      }
      const tsx = MX + (A.tx - this.camX) * 2, tsy = MY + (A.ty - this.camY);
      if (k >= 1 && tsx >= MX + 1 && tsx < MX + VW * 2 - 3 && tsy >= MY && tsy < MY + VH) { d.set(tsx - 1, tsy, '[', '#ff6a4a'); d.set(tsx + 2, tsy, ']', '#ff6a4a'); }
    }
    this.drawPerspective(ui, this.frameDt);
    this.drawVolleyHud(ui);
    // Round banner
    if (this.banner) {
      const t = this.banner;
      const w = t.text.length + 8;
      const x = MX + VW - Math.floor(w / 2), y = MY + 3;
      const a = Math.min(1, t.t * 3);
      d.fill(x, y, w, 3, ' ', C.bright, lerp('#000', '#2a1c08', a));
      d.hline(x, y, w, lerp('#000', C.accent, a), '━');
      d.hline(x, y + 2, w, lerp('#000', C.accent, a), '━');
      d.text(x + 4, y + 1, t.text, lerp('#000', t.color, a), undefined, 99, true);
    }
    this.drawDistortion(d);
    // Screen flash
    if (this.fx.flash > 0) {
      for (let vy = 0; vy < VH; vy++) for (let vx = 0; vx < VW * 2; vx++) {
        d.setBg(MX + vx, MY + vy, lerp(d.getBg(MX + vx, MY + vy), '#fff4e0', this.fx.flash * 0.4));
      }
    }
  }

  drawParticles(d: Display): void {
    const toScreen = (x: number, y: number): [number, number] | null => {
      const tx = Math.round(x), ty = Math.round(y);
      if (tx < this.camX || ty < this.camY || tx >= this.camX + VW || ty >= this.camY + VH) return null;
      return [MX + (tx - this.camX) * 2, MY + (ty - this.camY)];
    };
    // Beams
    for (const bm of this.fx.beams) {
      if (bm.delay && bm.delay > 0) continue;
      const k = bm.life / bm.max;
      const len = Math.hypot(bm.x1 - bm.x0, bm.y1 - bm.y0);
      const n = Math.max(1, Math.ceil(len * 2));
      const ang = Math.atan2(bm.y1 - bm.y0, (bm.x1 - bm.x0) * 1);
      const a = ((ang * 180) / Math.PI + 360) % 180;
      const g = a < 22.5 || a >= 157.5 ? '─' : a < 67.5 ? '╲' : a < 112.5 ? '│' : '╱';
      const col = lerp(bm.core, bm.color, Math.min(1, k * 1.6));
      const fade = k > 0.6 ? 1 - (k - 0.6) / 0.4 : 1;
      // Beam grows out from the muzzle during the first 30%
      const reachF = Math.min(1, k / 0.25);
      const head = Math.floor(n * reachF);
      for (let s = 1; s <= head; s++) {
        const x = bm.x0 + ((bm.x1 - bm.x0) * s) / n, y = bm.y0 + ((bm.y1 - bm.y0) * s) / n;
        const p = toScreen(x, y);
        if (!p) continue;
        const tip = s === head && reachF < 1;
        const glyph = tip ? '◆' : bm.crackle ? ['~', '≈', '*', '╳', g][Math.floor(Math.random() * 5)] : g;
        // A thin glowing line: bright core glyph, only a faint halo on the ground beneath
        const bg = lerp(d.getBg(p[0], p[1]), bm.color, (tip ? 0.4 : 0.18) * fade);
        d.wide(p[0], p[1], glyph, tip ? bm.core : lerp(d.getBg(p[0], p[1]), col, fade), bg);
      }
    }
    for (const p of this.fx.parts) {
      if (p.delay && p.delay > 0) continue;
      const s = toScreen(p.x, p.y);
      if (!s) continue;
      const k = Math.min(1, p.life / p.max);
      const col = lerp(p.c0, p.c1, k);
      const glyphs = Array.isArray(p.glyph) ? p.glyph : [p.glyph];
      const gch = glyphs[Math.floor(k * glyphs.length * 0.999)];
      const bgNow = d.getBg(s[0], s[1]);
      if (gch === '░' || gch === '▒') {
        // smoke only tints the background, preserving the glyph beneath
        const a = (gch === '▒' ? 0.5 : 0.3) * (1 - k);
        const i = s[1] * COLS + s[0];
        d.bg[i] = lerp(bgNow, col, a); d.bg[i + 1] = d.bg[i];
        d.fg[i] = lerp(d.fg[i], col, a * 0.5);
        continue;
      }
      d.wide(s[0], s[1], gch, col, lerp(bgNow, col, 0.25 * (1 - k)));
    }
  }

  drawTopBar(ui: UI): void {
    const d = ui.d, b = this.b;
    d.fill(0, 0, COLS, 1, ' ', C.text, '#0c1218');
    const mi = MISSION_INFO[this.rt.spec.type];
    let x = 1;
    x += d.text(x, 0, `${mi.glyph} ${this.title || mi.name.toUpperCase()}`, C.accent, undefined, 40, true) + 2;
    x += d.text(x, 0, `ROUND ${b.round}`, C.bright, undefined, 99, true) + 2;
    for (let p = 5; p >= 1; p--) {
      const cur = p === b.phase;
      const us = b.live().filter((u) => u.phase === p && (SIDE(u.team) === 0 || b.seen[0].has(u.id)));
      const bg = cur ? C.accent : '#16202a';
      d.text(x, 0, ` ${p} `, cur ? C.bg : C.dim, bg, 99, true);
      x += 3;
      for (const u of us) {
        const col = u.team === 0 ? (u.pilot?.color ?? C.player) : u.team === 2 ? C.ally : C.enemy;
        const g = this.glyphOf(u);
        if (u.team === 0 && u.pilot) { d.text(x, 0, u.pilot.sigil, u.acted ? scale(col, 0.4) : col, '#0c1218'); x++; }
        d.text(x, 0, g, u.acted ? scale(col, 0.4) : col, '#0c1218', 99, true);
        x += g.length + 1;
      }
      x++;
    }
    // Resolve
    x = 102;
    d.text(x, 0, 'RESOLVE', C.dim);
    const r = b.resolve[0], cost = b.resolveCost();
    simpleBar(d, x + 8, 0, 20, r / b.resolveMax[0], r >= cost ? '#d89a30' : '#7a5a2a', '#1a1a14', cost / b.resolveMax[0]);
    d.text(x + 29, 0, String(Math.floor(r)).padStart(3), r >= cost ? C.accent : C.dim);
    ui.setTip(ui.hover(x, 0, 32, 1) ? [`{#f0a830}Resolve{/} ${Math.floor(r)}/${b.resolveMax[0]}`, `Precision Strike and Vigilance cost ${cost}. Gained by dealing damage, destroying locations and kills, and each round from company morale.`] : undefined);
    if (ui.button(136, 0, 'Withdraw', { style: 'plain', fg: C.dim, tip: 'Call the dropship and abandon the contract.' })) this.confirmWithdraw = true;
    d.text(146, 0, `${this.speed}x`, C.faint);
    if (ui.button(92, 0, isMuted() ? '♪ off' : '♪ on', { style: 'plain', fg: C.dim, tip: 'Toggle sound' })) setMuted(!isMuted());
  }

  drawBottom(ui: UI): void {
    const d = ui.d, b = this.b, m = b.map;
    const y0 = MY + VH;
    d.fill(0, y0, PX - 1, ROWS - y0, ' ', C.text, C.panel);
    d.hline(0, y0, PX - 1, C.border);
    const bi = BIOME_INFO[m.biome];
    const env = ` ${bi.name}${m.style && m.style !== 'open' ? ` · ${MAP_STYLE_INFO[m.style].short}` : ''}${m.night ? ' · Night' : ''} · cooling ×${bi.heatMult} `;
    // Tile info, cut short before the [Z] legend
    const ht = this.hoverTile;
    if (ht >= 0) {
      const t = TERRAIN[m.terr[ht]];
      const e = m.elev[ht];
      const s = b.structAt(ht % m.w, (ht / m.w) | 0);
      let info = ` ${s ? s.name : t.name}${e ? ` · Elev ${e}` : ''}${t.cover ? ` · Cover ${Math.round(t.cover * 100)}%` : ''}${t.cool ? ` · +${t.cool} cooling` : ''}${s ? ` · ${Math.max(0, s.hp)}/${s.maxHp} HP${s.objective ? ' · OBJECTIVE' : ''}` : ''} `;
      d.text(1, y0, info.slice(0, PX - 2 - env.length - 35), C.dim, C.panel);
    }
    d.text(PX - 2 - env.length, y0, env, C.faint, C.panel);
    // Elevation tint legend while [Z] is on
    {
      const mode = ELEV_MODES[this.elevMode];
      const lx = PX - 2 - env.length - 34;
      d.text(lx, y0, ` [Z] ${mode.toUpperCase()}`.padEnd(14), C.dim, C.panel);
      if (mode === 'Tint') ['#1a3a6a', '#2a7a4a', '#b0a030', '#c0502a'].forEach((col, k) => { d.text(lx + 14 + k * 5, y0, ` ${k} `, C.bright, col); });
      else if (mode === 'Numbers') d.text(lx + 14, y0, ' digit = height ', C.faint, C.panel);
      else if (mode === 'Topo') d.text(lx + 14, y0, ' lighter = higher ', C.faint, C.panel);
      else if (mode === 'Blocks') d.text(lx + 14, y0, ' face = drop ', C.faint, C.panel);
    }
    // Action bar
    this.drawActions(ui, 1, y0 + 1);
    // Log
    const ly = y0 + 4, lh = ROWS - ly;
    const lw = 62;
    const lines: { text: string; color?: string; icon?: [string, string] }[] = [];
    for (const l of this.logLines) wrap(l.text, lw - 4).forEach((w, k) => { if (k) for (const v of wrap(w, lw - 6)) lines.push({ text: '  ' + v, color: l.color }); else lines.push({ text: w, color: l.color, icon: l.icon }); });
    const scrolledUp = this.logScroll.scroll < lines.length - lh;
    const vis = scrolledUp ? lh - 1 : lh;
    if (this.logScroll.scroll > lines.length - vis) this.logScroll.scroll = Math.max(0, lines.length - vis);
    let whl = ui.wheel(0, ly, lw, lh);
    if (ui.key('PageUp')) whl -= vis - 1;
    if (ui.key('PageDown')) whl += vis - 1;
    if (whl) this.logScroll.scroll = Math.max(0, Math.min(lines.length - vis, this.logScroll.scroll + whl));
    for (let k = 0; k < vis; k++) {
      const l = lines[this.logScroll.scroll + k];
      if (!l) break;
      const age = lines.length - (this.logScroll.scroll + k);
      if (l.icon) d.text(1, ly + k, l.icon[0], age <= 3 ? l.icon[1] : scale(l.icon[1], 0.7), C.panel);
      d.ctext(3, ly + k, l.text, age <= 3 ? l.color ?? C.text : scale(l.color ?? C.text, 0.7), C.panel, lw - 4);
    }
    if (scrolledUp) d.text(1, ROWS - 1, '▼ newer entries below · PgDn / wheel', C.accent, C.panel);
    // Objectives
    const ox = lw + 1;
    d.vline(ox - 1, ly - 1, lh + 1, C.border);
    d.text(ox + 1, ly - 1, ' OBJECTIVES ', C.accent, C.panel, 99, true);
    let oy = ly;
    for (const o of this.rt.objectives) {
      const mark = o.status === 'done' ? '{#6ad46a}■{/}' : o.status === 'failed' ? '{#e8503a}✕{/}' : o.primary ? '{#f0a830}□{/}' : '{#6d7f8a}◇{/}';
      const txt = wrap(`${o.text}${o.progress ? ` {#6d7f8a}(${o.progress}){/}` : ''}`, PX - ox - 5);
      d.ctext(ox + 1, oy, mark, C.text, C.panel);
      txt.forEach((t, i) => d.ctext(ox + 3, oy + i, t, o.primary ? C.text : C.dim, C.panel, PX - ox - 5));
      oy += txt.length;
      if (oy >= ROWS) break;
    }
  }

  drawActions(ui: UI, x: number, y: number): void {
    const b = this.b;
    const u = this.sel;
    const act = this.playerTurn() && this.canAct(u);
    if (!act || !u) {
      const busy = this.lastActor === 'ai' || this.queue.length || this.anims.length;
      const who = busy ? (this.playingTeam === 0 && this.lastActor !== 'ai' ? 'RESOLVING' : this.playingTeam === 0 ? 'ALLIED ACTIVITY' : 'ENEMY ACTIVITY') : '';
      ui.d.text(x, y, who ? `▌ ${who}…` : '', who === 'ENEMY ACTIVITY' ? C.enemy : C.cyan, undefined, 99, true);
      if (who) ui.d.text(x, y + 1, '[+/-] change speed', C.faint);
      return;
    }
    const canMove = !u.moved && !u.cannotMove && !u.prone && !u.shutdown && !(u.attacked && !has(u.pilot ?? undefined, 'ace'));
    const mech = b.isMech(u);
    let cx = x, by = y;
    const btn = (label: string, key: string, active: boolean, disabled: boolean, tip: string, fn: () => void) => {
      if (ui.button(cx, by, label, { key, active, disabled, tip })) fn();
      cx += vlen(label) + key.length + 4;
    };
    btn('Move', 'W', this.mode === 'move', !canMove, 'Click a blue tile to walk, amber to sprint. Click again (or Space) to confirm. Press [W] again to hide the movement overlay and see the terrain.', () => { this.mode = this.mode === 'move' ? 'look' : 'move'; this.pending = null; });
    btn('Jump', 'J', this.mode === 'jump', !canMove || u.stats.jump <= 0, `Jump up to ${u.stats.jump} tiles over any terrain. Generates 3 heat per tile.`, () => { this.mode = this.mode === 'jump' ? 'move' : 'jump'; });
    btn('Melee', 'M', this.mode === 'melee', !canMove || !mech, `Move and strike an adjacent enemy for ${u.stats.meleeDmg} damage and heavy stability damage.`, () => { this.mode = this.mode === 'melee' ? 'move' : 'melee'; this.meleeTarget = null; });
    btn('DFA', 'D', this.mode === 'dfa', !canMove || !mech || u.stats.jump <= 0, `Death From Above: jump onto an enemy for ${u.stats.dfaDmg} damage. Damages your legs.`, () => { this.mode = this.mode === 'dfa' ? 'move' : 'dfa'; this.meleeTarget = null; });
    btn('Fire', 'F', false, !b.canAttack(u) || (!this.target && !this.tStruct), 'Fire selected weapons at the target.', () => this.fire(u));
    btn('Precision', 'P', this.mode === 'called', !this.target || this.target.frame.kind !== 'mech' || !b.canAttack(u) || b.resolve[0] < b.resolveCost(), `Precision Strike (${b.resolveCost()} Resolve): choose the hit location on the target's paper doll. Head only if prone or shut down.`, () => this.togglePrecision(u));
    cx = x; by = y + 1;
    btn('Brace', 'B', false, !mech || u.attacked, 'Guarded (-40% damage), clears stability. Ends activation.', () => this.actBrace(u));
    btn('Vigil', 'V', false, !mech || u.attacked || b.resolve[0] < b.resolveCost(), `Vigilance (${b.resolveCost()} Resolve): Guarded + Entrenched, clears stability and debuffs. Ends activation.`, () => this.actVigilance(u));
    btn('Reserve', 'R', false, b.active === u || u.phase <= 1, 'Delay this unit to the next phase.', () => this.actReserve(u));
    if (has(u.pilot ?? undefined, 'sensorlock')) btn('Lock', 'L', this.mode === 'lock', !b.canAttack(u), 'Sensor Lock a detected enemy: -2 evasion, visible to all. Uses your attack.', () => { this.mode = this.mode === 'lock' ? 'move' : 'lock'; });
    if (mech) btn(this.ejectArm ? 'EJECT!' : 'Eject', 'X', this.ejectArm, false, 'Eject the pilot. The \'Mech is abandoned but recoverable; the pilot survives. Press twice.', () => this.actEject(u));
    btn(this.mode === 'facing' ? 'Confirm' : 'Done', 'E', this.mode === 'facing', false, 'End activation: choose a facing with the mouse, then click.', () => {
      if (this.mode === 'facing') this.confirmFacing(u); else { this.mode = 'facing'; this.facingDir = u.facing; }
    });
    // Mode hint line
    const hint = this.mode === 'look' ? 'Movement overlay hidden. [W] shows it again.' : u.prone && this.mode === 'move' ? '{#f0d050}PRONE{/} — this \'Mech stands up when it acts: no move this turn, but it can still [F]ire, [B]race, or [X] eject.' : u.shutdown ? '{#ff6a2a}SHUTDOWN{/} — [Space] restarts the reactor (this uses the whole activation).' : this.mode === 'facing' ? (u.moved === 'sprint' ? 'After a sprint you can only turn 45° from your run. Click/[E] confirms.' : 'Point to set facing. Click/[E] confirms, [Esc] goes back.') :
      this.mode === 'called' ? (this.calledLoc ? `PRECISION: aiming at the ${locName(this.calledLoc)}. [F]ire, or click another location.` : `PRECISION: click a location on the target doll, then [F]ire.${this.target && !this.target.prone && !this.target.shutdown ? ' Head: only when prone or shut down.' : ''}`) :
      this.mode === 'melee' || this.mode === 'dfa' ? (this.meleeTarget ? 'Click a highlighted tile, or the target again.' : 'Click an adjacent-reachable enemy.') :
      this.mode === 'lock' ? 'Click a detected enemy to Sensor Lock.' :
      this.pending ? `[Space]/click again to move · ${pipStr(this.b.pipsFor(u, this.pending.mode, this.pendingSteps(u)), this.b.maxPips(u))}${this.pending.mode === 'jump' ? ` · {#ff8a4a}+${this.pendingSteps(u) * 3} heat → ${Math.round(u.heat + this.pendingSteps(u) * 3)}/${u.stats.heatCap}{/}` : ''}` :
      (this.target || this.tStruct) && b.canAttack(u) ? (() => {
        const fs = this.fireSummary(u), tag = this.target ? this.glyphOf(this.target) : 'it';
        if (!fs.n) return `{#e8503a}${this.noFireReason(u)}{/}`;
        return `${this.autoPicked ? `Auto-target {#f2f6f8}${tag}{/}: click it or` : `Click ${tag} again or`} [F] to FIRE ${fs.n} weapon${fs.n === 1 ? '' : 's'}${this.multi.size ? ` at ${new Set(this.multi.values()).size + 1} targets` : ''} (~${Math.round(fs.ev)} dmg, +${fs.heat} heat).`;
      })() :
      u.moved || u.attacked ? (b.canAttack(u) ? 'Click a target and [F]ire, or [E] to end.' : '[E] to choose facing and end.') :
      'Move, attack or brace. [Tab] next unit. [I] inspect. [?] help.';
    if (this.flashMsg && this.time < this.flashMsg.until) ui.d.text(x, y + 2, this.flashMsg.text, this.flashMsg.color ?? C.red, undefined, 62);
    else ui.d.ctext(x, y + 2, `{#6d7f8a}${hint}{/}`, C.dim, undefined, 62);
  }

  /** A heavy hit lands: tear the picture, shake it, and freeze for a beat so it registers. */
  onVolleyTick(v: NonNullable<CombatScreen['vol']>, dmg: number): void {
    if (dmg <= 0) return;
    const share = v.hp0 ? dmg / v.hp0 : 0;
    const heavy = dmg >= 60 || share >= 0.2;
    if (!heavy) return;
    const k = Math.min(1, 0.35 + dmg / 180 + share);
    this.fx.glitch = Math.max(this.fx.glitch, k);
    this.fx.flash = Math.max(this.fx.flash, 0.12 + k * 0.15);
    this.fx.shake = Math.max(this.fx.shake, 0.3 + k * 0.5);
    if (v.t && SIDE(v.t.team) === 0) this.fx.hurt = Math.max(this.fx.hurt, k);
    this.wait += TUNE.hitStop * k; // hit-stop
  }

  /** Post-process the map: faint scanlines after a heavy hit, plus a red vignette when you're hurt. */
  drawDistortion(d: Display): void {
    const g = this.fx.glitch, h = this.fx.hurt;
    if (g <= 0.02 && h <= 0.02) return;
    if (g > 0.02) {
      // Faint scanlines across the whole view
      for (let y = MY; y < MY + VH; y += 2) for (let x = MX; x < MX + VW * 2; x++) { const i = y * COLS + x; d.bg[i] = lerp(d.bg[i], '#000000', 0.18 * g); }
    }
    if (h > 0.02) {
      for (let y = MY; y < MY + VH; y++) for (let x = MX; x < MX + VW * 2; x++) {
        const ex = Math.abs((x - MX) / (VW * 2) - 0.5) * 2, ey = Math.abs((y - MY) / VH - 0.5) * 2;
        const e = Math.max(0, Math.max(ex, ey) - 0.55) / 0.45;
        if (e > 0) { const i = y * COLS + x; d.bg[i] = lerp(d.bg[i], '#a01010', e * e * 0.6 * h); }
      }
    }
  }

  /** A running damage tally for the volley in progress, so the weight of an attack builds as it lands. */
  drawVolleyHud(ui: UI): void {
    const v = this.vol;
    if (!v) return;
    for (const tk of this.volTicks) if (this.time >= tk.at) { v.dmg += tk.dmg; v.hits += tk.hits; v.shots += tk.shots; tk.at = Infinity; this.onVolleyTick(v, tk.dmg); }
    const age = v.done ? this.time - v.done : 0;
    if (v.done && age > Math.max(1.6, TUNE.sheetHold)) { this.vol = null; return; }
    const seen = SIDE(v.a.team) === 0 || this.b.seen[0].has(v.a.id) || (v.t && SIDE(v.t.team) === 0);
    if (!seen || (this.uf && !this.uf.hidden)) return; // the record sheet carries the tally
    const d = ui.d;
    const fade = v.done ? Math.max(0, 1 - Math.max(0, age - 1.1) / 0.5) : 1;
    const col = (c: string) => lerp('#000000', c, fade);
    const bg = col('#0a0e12');
    const aName = this.b.displayName(v.a), tName = v.t ? this.b.displayName(v.t) : 'structure';
    const w = 50, x = MX + VW - (w >> 1), y = MY + VH - 5;
    d.fill(x, y, w, 4, ' ', C.text, bg);
    d.hline(x, y, w, col(SIDE(v.a.team) === 0 ? '#3a9ac0' : '#c04a3a'), '━');
    d.text(x + 2, y + 1, `${aName} ▸ ${tName}`, col(C.bright), bg, w - 18, true);
    const wl = v.weapons.join(' ');
    d.text(x + 2, y + 2, wl.length > w - 18 ? '…' + wl.slice(-(w - 19)) : wl, col(C.dim), bg);
    // Damage readout, coloured by how much of the target's remaining armour + structure it took
    const sev = v.hp0 ? v.dmg / v.hp0 : 0;
    const dc = v.dmg === 0 ? '#6d7f8a' : v.done && v.t && !v.t.alive ? '#ff5a3a' : sev >= 0.35 ? '#ff5a3a' : sev >= 0.15 ? '#f0a830' : '#f2f6f8';
    const num = `${v.dmg}`;
    d.text(x + w - 14, y + 1, 'DAMAGE', col(C.faint), bg);
    d.text(x + w - 2 - num.length, y + 1, num, col(dc), bg, 99, true);
    d.text(x + w - 14, y + 2, (v.done && v.t && !v.t.alive ? 'DESTROYED' : `${v.hits}/${v.shots} hit`).padStart(12), col(v.done && v.t && !v.t.alive ? '#ff5a3a' : C.dim), bg, 99, v.done && v.t ? !v.t.alive : false);
    if (v.t && v.hp0) {
      const bw = w - 4, fill = Math.min(bw, Math.round((v.dmg / v.hp0) * bw));
      for (let i = 0; i < bw; i++) d.set(x + 2 + i, y + 3, i < fill ? '▀' : '▔', col(i < fill ? dc : '#2a3238'), bg);
    }
  }

  pendingSteps(u: Unit): number {
    if (!this.pending) return 0;
    const m = this.b.map;
    const t = this.pending.tile;
    if (this.pending.mode === 'jump') return Math.round(dist(u.x, u.y, t % m.w, (t / m.w) | 0));
    const r = this.getReach(u);
    return this.b.pathTo(u, this.pending.mode === 'walk' ? r.walk : r.sprint, t, this.pending.mode).length - 1;
  }

  // ---- Right panel ----------------------------------------------------------------------
  drawPanel(ui: UI): void {
    const d = ui.d, b = this.b;
    d.fill(PX, MY, PW, ROWS - MY, ' ', C.text, C.panel);
    const m = b.map;
    const ht = this.hoverTile;
    const hovered = ht >= 0 ? b.unitAt(ht % m.w, (ht / m.w) | 0) : undefined;
    if (this.view && !this.view.alive && !this.view.fled) this.view = null;
    const u = this.view ?? this.sel ?? b.active ?? this.rt.playerUnits.find((x) => x.alive) ?? null;
    let y = MY;
    if (u) y = this.drawUnitCard(ui, u, PX, y, true);
    if (this.view && u === this.view) d.text(PX + 1, y, '◂ viewing — click it again or [Esc] to return', C.cyan, C.panel, PW - 2);
    // Target / hover card
    let t: Unit | null = null;
    if (hovered && hovered !== u && (SIDE(hovered.team) === 0 || b.seen[0].has(hovered.id))) t = hovered;
    else if (this.target) t = this.target;
    if (t) this.drawTargetCard(ui, u, t, PX, y + 1);
    else if (!this.tStruct) this.drawRoster(ui, PX, y + 1);
    else if (this.tStruct) {
      const s = this.tStruct;
      ui.header(PX, y + 1, PW, `TARGET: ${s.name.toUpperCase()}`, C.bg, '#c06040');
      d.text(PX + 1, y + 3, `Structure ${Math.max(0, s.hp)}/${s.maxHp}`, C.text);
      simpleBar(d, PX + 1, y + 4, 30, s.hp / s.maxHp, '#c06040');
      // Why (or how well) the selected unit can hit it
      if (u && u.team === 0 && b.canAttack(u)) {
        const res = b.weaponsOf(u).map((w) => b.hitChance(u, null, item(w.id), this.plan ?? u, undefined, false, s));
        const ok = res.filter((h) => h.ok);
        if (ok.length) d.ctext(PX + 1, y + 6, `{#6ad46a}${ok.length}{/} weapon${ok.length > 1 ? 's' : ''} in range · best {#f2f6f8}${Math.round(Math.max(...ok.map((h) => h.chance)))}%{/}. Click again or [F] to fire.`, C.dim, undefined, PW - 2);
        else d.text(PX + 1, y + 6, `Cannot fire: ${res[0]?.reason ?? 'no weapons'}.`, C.red, undefined, PW - 2);
      }
    }
  }

  drawRoster(ui: UI, x: number, y: number): void {
    const d = ui.d, b = this.b;
    ui.header(x, y, PW, 'LANCE STATUS', C.bg, '#2a5a70');
    let yy = y + 1;
    const units = b.units.filter((u) => SIDE(u.team) === 0 && u.deployed && u.tag !== 'convoy');
    const convoy = b.units.filter((u) => SIDE(u.team) === 0 && u.tag === 'convoy');
    for (const u of units) {
      if (yy >= ROWS - 1) break;
      const f = u.frame;
      let arm = 0, marm = 0, st = 0, mst = 0;
      for (const k in f.maxArmor) { arm += f.armor[k]; marm += f.maxArmor[k]; }
      for (const k in f.maxStruct) { st += Math.max(0, f.struct[k]); mst += f.maxStruct[k]; }
      const hov = ui.hover(x, yy, PW, 2) && u.alive && u.team === 0;
      const bg = hov ? '#16222c' : C.panel;
      d.fill(x, yy, PW, 2, ' ', C.text, bg);
      const col = !u.alive ? C.faint : u.team === 0 ? C.player : C.ally;
      d.text(x + 1, yy, this.glyphOf(u), u.alive && u.team === 0 && u.pilot ? u.pilot.color : col, bg, 99, true);
      if (u.team === 0 && u.pilot) d.text(x + 4, yy, u.pilot.sigil, u.alive ? u.pilot.color : C.faint, bg);
      d.text(x + 6, yy, (u.team === 0 ? u.name : b.chassisName(u)).slice(0, 11), u.alive ? C.bright : C.faint, bg);
      if (b.map.cargo?.carrier === u.id) d.text(x + 5, yy, '◆', '#4ad4e8', bg);
      d.text(x + 18, yy, frameTitle(f).slice(0, 18), C.dim, bg);
      const status = !u.alive ? (u.fled ? 'EXITED' : u.destroyHow === 'eject' ? 'EJECTED' : 'DESTROYED') : u.acted ? 'done' : u.shutdown ? 'SHUTDOWN' : u.phase === b.phase ? 'READY' : `ph ${u.phase}`;
      d.text(x + PW - 1 - status.length, yy, status, !u.alive ? (u.fled ? C.green : C.red) : status === 'SHUTDOWN' ? '#ff6a2a' : status === 'READY' ? C.accent : C.faint, bg);
      if (u.alive) {
        d.text(x + 1, yy + 1, 'A', C.faint, bg); simpleBar(d, x + 2, yy + 1, 12, arm / Math.max(1, marm), '#a8b8c0', '#161c22');
        d.text(x + 15, yy + 1, 'S', C.faint, bg); simpleBar(d, x + 16, yy + 1, 10, st / Math.max(1, mst), healthColor(st / Math.max(1, mst)), '#161c22');
        if (b.isMech(u)) {
          d.text(x + 28, yy + 1, 'H', '#ff8a4a', bg); simpleBar(d, x + 29, yy + 1, 9, u.heat / u.stats.heatCap, '#ff6a2a', '#1a1210', 0.75, '#ff3a1a');
          const hs = heatState(u.heat, u.stats.heatCap, false);
          if (hs && !u.shutdown) d.text(x + 37, yy, hs.label === 'OVERHEAT' ? 'HOT' : '', hs.color, bg, 99, true);
        }
        if (ui.hover(x, yy, PW, 2)) ui.setTip([`${u.name}: armor ${arm}/${marm}, structure ${st}/${mst}${b.isMech(u) ? `, heat ${Math.round(u.heat)}/${u.stats.heatCap}` : ''}`]);
        if (u.pilot && u.team === 0) d.ctext(x + 41, yy + 1, healthPips(u.pilot), C.text, bg);
      }
      if (hov) { ui.cursor = 'pointer'; if (ui.click(x, yy, PW, 2)) { if (this.canAct(u) && !b.active) this.select(u); else if (u !== this.sel) this.view = this.view === u ? null : u; this.centerOn(u.x, u.y); } }
      yy += 2;
    }
    // Escorted convoy: one compact row, a health block per vehicle
    if (convoy.length && yy < ROWS - 1) {
      d.text(x + 1, yy, 'CONVOY', C.ally, undefined, 99, true);
      convoy.forEach((v, i) => {
        const f = v.frame;
        let hp = 0, mx = 0;
        for (const k in f.maxArmor) { hp += f.armor[k]; mx += f.maxArmor[k]; }
        for (const k in f.maxStruct) { hp += Math.max(0, f.struct[k]); mx += f.maxStruct[k]; }
        const st = v.fled ? 'SAFE' : !v.alive ? 'LOST' : `${Math.round((hp / Math.max(1, mx)) * 100)}%`;
        d.text(x + 9 + i * 11, yy, this.glyphOf(v), v.alive || v.fled ? C.ally : C.faint);
        d.text(x + 12 + i * 11, yy, st, v.fled ? C.green : !v.alive ? C.red : healthColor(hp / Math.max(1, mx)));
        if (ui.hover(x + 9 + i * 11, yy, 10, 1)) ui.setTip([`${b.fullName(v)}: ${v.fled ? 'reached the exit' : v.alive ? `armor+structure ${hp}/${mx}` : 'destroyed'}`]);
      });
      yy += 2;
    }
    this.drawThreats(ui, x, yy + 1);
  }

  /** Visible enemies ranked by how hard they could hit the selected unit from where they stand. */
  drawThreats(ui: UI, x: number, y: number): void {
    const d = ui.d, b = this.b;
    const u = this.sel ?? b.active ?? this.rt.playerUnits.find((x) => x.alive) ?? null;
    if (!u || !u.alive || SIDE(u.team) !== 0 || y >= ROWS - 4) return;
    const foes = b.units.filter((e) => e.alive && e.deployed && !e.fled && SIDE(e.team) === 1 && this.visibleUnit(e));
    if (!foes.length) return;
    ui.header(x, y, PW, `THREATS TO ${u.name.toUpperCase()}`, C.bg, '#703030');
    const rows = foes.map((e) => ({ e, dmg: Math.round(b.expectedDamage(e, u, { x: e.x, y: e.y, moved: null })), dd: dist(u.x, u.y, e.x, e.y) }))
      .sort((p, q) => q.dmg - p.dmg);
    let yy = y + 1;
    for (const r of rows) {
      if (yy >= ROWS - 1) break;
      const arc = attackArc(u, r.e.x, r.e.y);
      const hov = ui.hover(x, yy, PW, 1);
      const bg = hov ? '#1e1414' : C.panel;
      d.fill(x, yy, PW, 1, ' ', C.text, bg);
      d.text(x + 1, yy, this.glyphOf(r.e), C.enemy, bg, 99, true);
      d.text(x + 4, yy, b.chassisName(r.e), C.text, bg, 20);
      d.text(x + 25, yy, `${r.dd.toFixed(0).padStart(2)}▸`, C.dim, bg);
      d.text(x + 31, yy, arc === 'rear' ? 'REAR' : arc === 'front' ? 'front' : 'side', arc === 'rear' ? C.red : arc === 'front' ? C.faint : C.warn, bg);
      d.text(x + 38, yy, r.dmg ? `~${r.dmg} dmg` : 'no shot', r.dmg >= 60 ? C.red : r.dmg ? C.orange : C.faint, bg);
      if (hov) { ui.setTip([`${b.chassisName(r.e)} (${r.dd.toFixed(0)} tiles away) could deal ~${r.dmg} damage to ${u.name} from its current position.`, `It sees ${u.name}'s ${arc} arc.`]); if (ui.click(x, yy, PW, 1)) this.centerOn(r.e.x, r.e.y); }
      yy++;
    }
  }

  drawUnitCard(ui: UI, u: Unit, x: number, y: number, full: boolean): number {
    const d = ui.d, b = this.b;
    const side = SIDE(u.team);
    const col = u.team === 0 ? C.player : u.team === 2 ? C.ally : C.enemy;
    const carry = b.map.cargo?.carrier === u.id ? '◆ ' : '';
    const hdr = carry + (u.pilot && u.team === 0 ? `${u.pilot.callsign.toUpperCase()} · ${frameTitle(u.frame)}` : frameTitle(u.frame));
    ui.header(x, y, PW, hdr, C.bg, side === 0 ? '#3a9ac0' : '#c04a3a');
    d.text(x + PW - 1 - classTag(u.frame).length, y, classTag(u.frame), C.bg, undefined, 99, true);
    y++;
    if (u.pilot) {
      const p = u.pilot;
      d.ctext(x + 1, y, `${u.team === 0 ? `${iconTag(p)} ${p.name}` : 'Enemy pilot'}  ${skillLine(p)}  ${healthPips(p)}`, C.text);
      const abil = p.abilities.map((a) => ability(a).name).join(', ');
      if (abil) d.text(x + 1, y + 1, abil, C.dim, undefined, PW - 2);
      if (ui.hover(x, y, PW, 2)) ui.setTip([`{#f2f6f8}${p.name}{/} "${p.callsign}"`, `Gunnery ${p.gun} · Piloting ${p.pil} · Guts ${p.gut} · Tactics ${p.tac}`, `Health ${health(p) - p.injuries}/${health(p)}`, ...p.abilities.map((a) => `{#f0a830}${ability(a).name}{/}: ${ability(a).desc}`)]);
    }
    y += 2;
    const rects = drawDoll(ui, x + 1, y, u.frame, {});
    void rects;
    // Stats column right of doll
    const sx = x + 32;
    const s = u.stats;
    if (b.isMech(u)) {
      const wOn = this.sel === u ? this.firePlan(u).flatMap((p) => p.weapons) : [];
      const proj = b.projectedHeat(u, wOn) + (this.pending?.mode === 'jump' ? this.pendingSteps(u) * 3 : 0);
      const hs = heatState(u.heat, s.heatCap, u.shutdown), hp = heatState(proj, s.heatCap, false);
      d.text(sx, y, hs ? hs.label : 'HEAT', hs ? hs.color : '#ff8a4a', undefined, 99, !!hs);
      d.ctext(sx + 10, y, `${Math.round(u.heat)}${Math.round(proj) !== Math.round(u.heat) ? `→{${hp?.label === 'OVERHEAT' ? '#ff4a2a' : '#e8d0b0'}}${Math.round(proj)}{/}` : `/${s.heatCap}`}`, C.text);
      heatBar(d, sx, y + 1, 16, u.heat, proj, s.heatCap, b.dissipation(u));
      if (ui.hover(sx, y, 17, 2)) ui.setTip([`Heat ${Math.round(u.heat)}/${s.heatCap}${Math.round(proj) !== Math.round(u.heat) ? ` → ${Math.round(proj)} with this attack` : ''}. Cools ${b.dissipation(u)} at the end of each turn.`, 'Bright fill: heat now. Dark fill: heat this attack adds. Red line (75%): past it the \'Mech is OVERHEATING (-10% accuracy, internal damage). At 100% it shuts down.']);
      d.text(sx, y + 2, 'STABILITY', '#8ab4ff');
      simpleBar(d, sx, y + 3, 16, u.stab / s.stabMax, u.unsteady ? '#f0d050' : '#4a7ad0', '#141a24', 0.5);
      if (ui.hover(sx, y + 2, 17, 2)) ui.setTip(['Stability damage from heavy impacts. Past 50% the unit is Unsteady (loses evasion); at 100% it is knocked down. Bracing clears it.']);
    }
    // While a destination is hovered or pending, the row previews the evasion that move would give
    const pv = u === this.sel ? this.preview : null;
    d.text(sx, y + 4, 'EVASION', pv ? C.bright : C.dim);
    if (pv) d.text(sx + 8, y + 4, `▸${pipStr(pv.pips, b.maxPips(u))}`, '#c8dcff');
    else d.text(sx + 8, y + 4, pipStr(u.pips, b.maxPips(u)), '#8ab4ff');
    if (ui.hover(sx, y + 4, 17, 1)) {
      const ev = has(u.pilot ?? undefined, 'evasive');
      ui.setTip([`Evasion ${pipStr(u.pips, b.maxPips(u))}${pv ? `  →  ${pipStr(pv.pips, b.maxPips(u))} after this ${pv.mode} of ${pv.steps}` : ''}`,
        `Each pip: -8% to be hit (-5% in melee). One pip per ${ev ? '1.6' : '2'} tiles walked${ev ? ' (Evasive Movement)' : ''}, +1 for sprinting; a jump gives 1 per 2 tiles +1. Max ${b.maxPips(u)}. Each attack against the unit strips one.`]);
    }
    d.text(sx, y + 5, `Move ${s.walk}/${s.sprint}${s.jump ? ` Jump ${s.jump}` : ''}`, C.dim);
    d.text(sx, y + 6, `Phase ${u.phase}${u.reserved ? ' (res)' : ''}`, C.dim);
    const tags: [string, string][] = [];
    if (u.guarded) tags.push(['GUARDED', '#8ab4ff']);
    if (u.entrenched) tags.push(['ENTRENCHED', '#5fd0e8']);
    if (u.unsteady) tags.push(['UNSTEADY', '#f0d050']);
    if (u.prone) tags.push(['PRONE', '#f0d050']);
    if (u.shutdown) tags.push(['SHUTDOWN', '#ff6a2a']);
    if (u.sensorLocked) tags.push(['LOCKED', '#5fd0e8']);
    if (u.accDebuff) tags.push(['SCRAMBLED', '#b27ae8']);
    if (this.isMechOverheat(u)) tags.push(['OVERHEAT', '#ff6a2a']);
    const tt = TERRAIN[b.map.terr[u.y * b.map.w + u.x]];
    if (tt.cover) tags.push([`COVER ${Math.round(tt.cover * 100)}%`, '#6ad46a']);
    let ty = y + 7, tx = sx;
    for (const [tg, c] of tags) {
      if (tx + tg.length > x + PW - 1) { tx = sx; ty++; }
      if (ty > y + 9) break;
      d.text(tx, ty, tg, C.bg, c);
      tx += tg.length + 1;
    }
    y += DOLL_H_PLUS;
    if (full) {
      // A fixed-height weapon block keeps the panels below from jumping as you switch 'Mechs
      const y0 = y;
      y = Math.max(this.drawWeaponList(ui, u, this.target ?? this.hoverEnemy(u), x, y, this.tStruct), y0 + 11);
    }
    return y;
  }

  /** A visible enemy under the mouse, for previewing hit chances before choosing a target. */
  hoverEnemy(u: Unit): Unit | null {
    if (u !== this.sel || u.team !== 0) return null;
    const ht = this.hoverTile, m = this.b.map;
    if (ht < 0) return null;
    const e = this.b.unitAt(ht % m.w, (ht / m.w) | 0);
    return e && SIDE(e.team) === 1 && this.b.seen[0].has(e.id) ? e : null;
  }

  isMechOverheat(u: Unit): boolean { return this.b.isMech(u) && u.heat > u.stats.heatCap * 0.75; }

  drawWeaponList(ui: UI, u: Unit, t: Unit | null, x: number, y: number, s: Structure | null): number {
    const d = ui.d, b = this.b;
    d.text(x + 1, y, 'WEAPON', C.faint);
    d.text(x + 19, y, 'DMG  HT  RANGE  AMMO  HIT', C.faint);
    y++;
    const ws = b.weaponsOf(u);
    const deadWs = u.frame.items.filter((c) => c.dead && item(c.id).kind === 'weapon');
    const mine = u === this.sel && u.team === 0;
    ws.forEach((wc, i) => {
      const w = item(wc.id);
      const off = this.weaponsOff.has(wc);
      const ammoOk = b.hasAmmo(u, wc);
      const from = mine && this.plan ? this.plan : u;
      const meleeMode = this.mode === 'melee' || this.mode === 'dfa';
      const multiT = this.multi.get(wc);
      const hc = multiT && mine ? b.hitChance(u, multiT, w, from) : (t || s) && mine && !meleeMode ? b.hitChance(u, t, w, from, undefined, !!this.calledLoc, s ?? undefined) : null;
      const on = mine && !off && ammoOk && (!hc || hc.ok);
      const hov = mine && ui.hover(x, y, PW, 1);
      const bg = hov ? '#1a2630' : C.panel;
      d.fill(x, y, PW, 1, ' ', C.text, bg);
      d.text(x + 1, y, mine ? (on || multiT ? '■' : '□') : ' ', multiT ? C.orange : on ? C.accent : C.faint, bg);
      d.text(x + 3, y, `${i + 1}`, C.faint, bg);
      d.text(x + 5, y, w.name.slice(0, 13), !ammoOk ? C.faint : on ? C.bright : C.text, bg);
      const dmg = (w.shots ?? 1) > 1 ? `${w.dmg}x${w.shots}` : `${w.dmg}`;
      d.text(x + 19, y, dmg.padEnd(5), C.text, bg);
      d.text(x + 24, y, String(w.heat).padStart(2), '#ff8a4a', bg);
      d.text(x + 28, y, `${w.min ? w.min + '-' : ''}${w.lr}`.padEnd(6), C.dim, bg);
      if (w.ammo) {
        const n = u.frame.items.filter((c) => !c.dead && c.id === w.ammo).reduce((a, c) => a + (c.ammo ?? 0), 0);
        const shots = Math.floor(n / (w.shots ?? 1));
        d.text(x + 35, y, String(shots).padStart(3), shots === 0 ? C.red : shots <= 2 ? C.warn : C.text, bg);
      } else d.text(x + 35, y, '  ∞', C.faint, bg);
      if (hc) {
        const txt = hc.ok ? `${Math.round(hc.chance)}%` : '--';
        d.text(x + 41, y, txt.padStart(4), hc.ok ? healthColor(hc.chance / 100) : C.faint, bg);
        if (hc.indirect) d.text(x + 46, y, 'IND', C.purple, bg);
      }
      if (multiT) d.text(x + 46, y, `→${this.glyphOf(multiT)}`, C.orange, bg);
      if (hov) {
        const tip = weaponTip(wc.id);
        if (hc && hc.ok) { tip.push(''); for (const [l, v] of hc.mods) tip.push(`${pad(l, 22)} ${v > 0 && l !== hc.mods[0][0] ? '+' : ''}${v}${l === hc.mods[0][0] ? '%' : ''}`); tip.push(`{#f2f6f8}${pad('Hit chance', 22)} ${Math.round(hc.chance)}%{/}`); }
        else if (hc) tip.push(`{#e8503a}${hc.reason}{/}`);
        ui.setTip(tip);
        if (ui.click(x, y, PW, 1)) {
          const alts = [...new Set(this.multi.values())];
          if (alts.length && this.target) {
            // Multi-target: cycle primary → each extra target → off → primary
            const cyc: (Unit | 'off')[] = [this.target, ...alts, 'off'];
            const cur = off ? 'off' : this.multi.get(wc) ?? this.target;
            const nx = cyc[(cyc.indexOf(cur) + 1) % cyc.length];
            this.weaponsOff.delete(wc); this.multi.delete(wc);
            if (nx === 'off') this.weaponsOff.add(wc); else if (nx !== this.target) this.multi.set(wc, nx);
          } else { if (off) this.weaponsOff.delete(wc); else this.weaponsOff.add(wc); this.multi.delete(wc); }
        }
      }
      y++;
    });
    for (const wc of deadWs) { d.text(x + 5, y, `${item(wc.id).name} ✕`, '#5a3030'); y++; }
    // Expected damage summary
    if (mine && (this.target || s) && this.mode !== 'melee' && this.mode !== 'dfa') {
      const fs = this.fireSummary(u);
      d.ctext(x + 1, y, `Selected: {#f2f6f8}${fs.n}{/} · expected {#f0d050}${Math.round(fs.ev)}{/} dmg${fs.red < 1 ? ` {#6ad46a}(-${Math.round((1 - fs.red) * 100)}% cover){/}` : ''} · {#ff8a4a}+${fs.heat}{/} heat`, C.dim, undefined, PW - 2);
      y++;
      if (b.isMech(u) && b.projectedHeat(u, this.firePlan(u).flatMap((p) => p.weapons)) >= u.stats.heatCap) { d.text(x + 1, y, this.heatConfirm ? '⚠ SHUTDOWN — press F again to fire' : '⚠ THIS ATTACK WILL SHUT YOU DOWN', '#ff6a2a', undefined, PW - 2, true); y++; }
      if (this.plan) { d.text(x + 1, y, `(odds shown from the planned destination)`, C.faint); y++; }
    }
    return y;
  }

  drawTargetCard(ui: UI, a: Unit | null, t: Unit, x: number, y: number): void {
    const d = ui.d, b = this.b;
    const side = SIDE(t.team);
    const hdr = side === 0 && t.pilot ? `${this.glyphOf(t)} ${t.pilot.callsign.toUpperCase()} · ${frameTitle(t.frame)}` : `${this.glyphOf(t)} · ${t.tag === 'target' ? '◎ TARGET · ' : ''}${frameTitle(t.frame)}`;
    ui.header(x, y, PW, hdr, C.bg, side === 0 ? '#2a7a9a' : '#a03a2a');
    d.text(x + PW - 1 - classTag(t.frame).length, y, classTag(t.frame), C.bg, undefined, 99, true);
    y++;
    const pf = a && a === this.sel && this.plan ? this.plan : a;
    const arc = a && pf && a !== t ? attackArc(t, pf.x, pf.y) : null;
    const tags: string[] = [];
    if (t.pilot && side === 1) tags.push(skillLine(t.pilot));
    tags.push(`{#8ab4ff}${pipStr(t.pips, b.maxPips(t))}{/}`);
    if (t.guarded) tags.push('{#8ab4ff}GUARDED -40%{/}');
    if (t.sensorLocked > 0) tags.push('{#5fd0e8}LOCKED{/}');
    const tcov = TERRAIN[b.map.terr[t.y * b.map.w + t.x]].cover;
    if (tcov) tags.push(`{#6ad46a}COVER -${Math.round(tcov * 100)}%{/}`);
    if (t.unsteady) tags.push('{#f0d050}UNSTEADY{/}');
    if (t.prone) tags.push('{#f0d050}PRONE{/}');
    if (t.shutdown) tags.push('{#ff6a2a}SHUTDOWN{/}');
    else if (b.isMech(t) && t.heat >= t.stats.heatCap * 0.75) tags.push('{#ff4a2a}OVERHEATING{/}');
    if (arc) tags.push(`{#6d7f8a}arc{/} {${arc === 'rear' ? '#6ad46a' : arc === 'front' ? '#c8d2d8' : '#f0d050'}}${arc.toUpperCase()}{/}`);
    d.ctext(x + 1, y, tags.join('  '), C.text, undefined, PW - 2);
    y++;
    // Called-shot percentages
    let pct: Record<string, number> | undefined;
    let hl: string | null = this.calledLoc;
    const calling = this.mode === 'called' && t === this.target && a;
    if (calling && t.frame.kind === 'mech' && a) {
      pct = {};
      const allowHead = t.prone || t.shutdown;
      const tb = b.hitTable(t, arc ?? 'front');
      let tot = 0;
      for (const k in tb) tot += tb[k];
      for (const l of ['HD', 'CT', 'LT', 'RT', 'LA', 'RA', 'LL', 'RL']) {
        if (l === 'HD' && !allowHead) continue;
        if ((t.frame.struct[l] ?? 0) <= 0) continue;
        const key = arc === 'rear' && ['CT', 'LT', 'RT'].includes(l) ? l + 'R' : l;
        const boost = tot * (0.35 + (a.pilot?.tac ?? 3) * 0.06);
        pct[l] = (((tb[key] ?? 0) + boost) / (tot + boost)) * 100;
      }
    }
    // Enemy loadout grouped by where it is mounted, so you know which part to shoot off; hovering a line lights that part
    const sx = x + 32;
    const groups = new Map<string, { n: string; sh: string; loc: string; c: number }>();
    for (const w of b.weaponsOf(t)) { const n = item(w.id).name, k = `${w.loc}|${n}`; const g = groups.get(k); if (g) g.c++; else groups.set(k, { n, sh: item(w.id).short, loc: w.loc, c: 1 }); }
    const wrows = [...groups.values()].sort((p, q) => LOC_ORDER.indexOf(p.loc) - LOC_ORDER.indexOf(q.loc));
    const more = wrows.length > 4 ? wrows.splice(3).length : 0;
    wrows.forEach((g, k) => { if (ui.hover(sx, y + 6 + k, 18, 1)) { if (!hl) hl = g.loc; ui.setTip([`${g.c > 1 ? g.c + '× ' : ''}${g.n}`, `Mounted in the ${locName(g.loc)}. Destroy that location to knock it out${t.frame.kind === 'mech' ? ' ([P] Precision Strike aims there)' : ''}.`]); } });
    let hovLoc: string | null = null;
    drawDoll(ui, x + 1, y, t.frame, { highlight: hl, pct, onHover: (l) => { hovLoc = l; } });
    if (calling && hovLoc === 'HD' && pct && pct.HD === undefined) ui.setTip(['Head: not targetable now', 'A standing \'Mech keeps its cockpit out of a called shot. Knock it down or make it shut down (overheat), and Precision Strike can aim at the head.']);
    if (calling && hovLoc && pct && (pct as Record<string, number>)[hovLoc] !== undefined) {
      ui.setTip([`Precision Strike: ${locName(hovLoc)}`, `Click to aim. ~${Math.round((pct as Record<string, number>)[hovLoc])}% of hits will land here.`]);
      if (ui.click(x + 1, y, 29, DOLL_H)) this.calledLoc = hovLoc;
    }
    // Right column: summary
    const f = t.frame;
    let arm = 0, marm = 0, st = 0, mst = 0;
    for (const k in f.maxArmor) { arm += f.armor[k]; marm += f.maxArmor[k]; }
    for (const k in f.maxStruct) { st += Math.max(0, f.struct[k]); mst += f.maxStruct[k]; }
    d.text(sx, y, 'ARMOR', C.dim); d.text(sx + 10, y, `${arm}`, C.text);
    simpleBar(d, sx, y + 1, 16, arm / Math.max(1, marm), '#a8b8c0');
    d.text(sx, y + 2, 'STRUCTURE', C.dim); d.text(sx + 10, y + 2, `${st}`, C.text);
    simpleBar(d, sx, y + 3, 16, st / Math.max(1, mst), '#d0a040');
    if (b.isMech(t)) {
      d.text(sx, y + 4, 'HEAT', '#ff8a4a');
      simpleBar(d, sx + 5, y + 4, 11, t.heat / t.stats.heatCap, '#ff6a2a', '#1a1210', 0.75, '#ff3a1a');
      d.text(sx, y + 5, 'STAB', '#8ab4ff');
      simpleBar(d, sx + 5, y + 5, 11, t.stab / t.stats.stabMax, t.unsteady ? '#f0d050' : '#4a7ad0', '#141a24', 0.5);
    }
    // Weapons (enemy loadout is visible)
    wrows.forEach((g, k) => {
      const on = hl === g.loc;
      d.text(sx, y + 6 + k, g.loc.padEnd(3), on ? C.accent : C.faint);
      // Long names ("6x Medium Laser") fall back to the item's short name so the row fits its 15 cells
      const lbl = (n: string) => `${g.c > 1 ? g.c + 'x ' : ''}${n}`;
      d.text(sx + 3, y + 6 + k, lbl(g.n).length > 15 && g.sh ? lbl(g.sh) : lbl(g.n), on ? C.bright : C.dim, undefined, 15);
    });
    if (more) d.text(sx + 3, y + 9, `+${more} more`, C.faint);
    y += DOLL_H + 1;
    // Melee / DFA preview
    if (a && a.team === 0 && side === 1 && this.canAct(a) && (this.mode === 'melee' || this.mode === 'dfa')) {
      const dfa = this.mode === 'dfa';
      const spots = b.meleeSpots(a, t, dfa);
      const ht = this.hoverTile;
      let spot = spots.has(ht) ? ht : -1;
      if (spot < 0) { let bc = Infinity; for (const [i, [cc]] of spots) if (cc < bc) { bc = cc; spot = i; } }
      d.text(x + 1, y, dfa ? 'DEATH FROM ABOVE' : 'MELEE', C.accent, undefined, 99, true);
      if (!spots.size) { d.text(x + 1, y + 1, 'No reachable attack position.', C.red); return; }
      const sx = spot % b.map.w, sy = (spot / b.map.w) | 0;
      const mc = b.meleeChance(a, t, dfa, { x: sx, y: sy });
      const marc = attackArc(t, sx, sy);
      const mdmg = dfa ? a.stats.dfaDmg : a.stats.meleeDmg;
      d.ctext(x + 1, y + 1, `Hit {#f2f6f8}${Math.round(mc.chance)}%{/} · damage {#f0d050}${t.guarded && marc !== 'rear' ? Math.round(mdmg * 0.6) : mdmg}{/} · arc {${marc === 'rear' ? '#6ad46a' : '#c8d2d8'}}${marc.toUpperCase()}{/}${spots.has(ht) ? ' {#6d7f8a}(this spot){/}' : ' {#6d7f8a}(nearest spot){/}'}`, C.dim, undefined, PW - 2);
      d.ctext(x + 1, y + 2, `Heavy stability damage${dfa ? ` · your legs take ~${Math.round(frameTons(a.frame) * 0.25)}` : ''}${b.weaponsOf(a).some((w) => item(w.id).hard === 'S') ? ' · +support weapons' : ''}`, C.faint, undefined, PW - 2);
      mc.mods.forEach(([l, v], k) => { if (y + 3 + k < ROWS) { d.text(x + 1, y + 3 + k, l.slice(0, 20), C.dim); d.text(x + 22, y + 3 + k, (k === 0 ? `${v}%` : `${v > 0 ? '+' : ''}${v}`).padStart(5), k === 0 ? C.text : v > 0 ? C.green : C.red); } });
      return;
    }
    // Hit chance breakdown vs this target
    if (a && a.team === 0 && t !== a && side === 1 && this.canAct(a)) {
      const sel = this.selectedWeapons(a, t);
      const w0 = sel[0] ?? this.b.weaponsOf(a)[0];
      if (w0) {
        const hc: HitCalc = b.hitChance(a, t, item(w0.id), pf ?? a, undefined, !!this.calledLoc);
        d.text(x + 1, y, `TO-HIT (${item(w0.id).short}) · range ${hc.range.toFixed(1)} of ${item(w0.id).lr}`, C.faint);
        y++;
        if (!hc.ok) d.text(x + 1, y, hc.reason, C.red);
        else {
          let yy = y;
          const cols = 2;
          hc.mods.forEach(([l, v], k) => {
            const cx = x + 1 + (k % cols) * 24, cy = yy + Math.floor(k / cols);
            if (cy >= ROWS - 1) return;
            const vs = k === 0 ? `${v}%` : `${v > 0 ? '+' : ''}${v}`;
            d.text(cx, cy, l.slice(0, 17), C.dim);
            d.text(cx + 18, cy, vs.padStart(5), k === 0 ? C.text : v > 0 ? C.green : v < 0 ? C.red : C.dim);
          });
          yy += Math.ceil(hc.mods.length / cols);
          if (yy < ROWS) d.text(x + 1, yy, `= ${Math.round(hc.chance)}% per shot`, C.bright, undefined, 99, true);
        }
      }
    }
    void structLoc;
  }

  // ---- Overlays -------------------------------------------------------------------------
  drawBriefing(ui: UI): void {
    const d = ui.d;
    const w = 70, x = MX + VW - w / 2;
    const lines: string[] = [];
    for (const l of this.rt.briefing) lines.push(...wrap(l, w - 6), '');
    const obs = this.rt.objectives.map((o) => `${o.primary ? '{#f0a830}□ PRIMARY{/}' : '{#6d7f8a}◇ OPTIONAL{/}'} ${o.text}${o.bonus ? ` {#f0c850}(+¢${Math.round(o.bonus).toLocaleString()}){/}` : ''}`);
    const h = lines.length + obs.length + 8;
    const y = MY + Math.floor((VH - h) / 2);
    ui.panel(x, y, w, h, 'MISSION BRIEFING', { fg: C.borderHi, bg: '#0a1016', style: 'double' });
    const mi = MISSION_INFO[this.rt.spec.type];
    d.text(x + 3, y + 2, `${mi.glyph} ${(this.title || mi.name).toUpperCase()}`, C.bright, undefined, w - 6, true);
    d.text(x + 3, y + 3, `${mi.desc}`, C.dim, undefined, w - 6);
    lines.forEach((l, i) => d.ctext(x + 3, y + 5 + i, l, C.text));
    obs.forEach((l, i) => d.ctext(x + 3, y + 5 + lines.length + i, l, C.text, undefined, w - 6));
    if (ui.button(x + w / 2 - 8, y + h - 2, 'DEPLOY LANCE', { key: 'Enter', style: 'block', w: 20, center: true }) || ui.key(' ')) {
      this.briefingOpen = false;
    }
  }

  drawHelp(ui: UI): void {
    const d = ui.d;
    const lines = [
      '{#f0a830}MOVEMENT{/}  Point at where you want to go: the path shows blue for a walk (may fire after), gold for a sprint (no attack; +1 evasion). Out of range, it snaps to the nearest tile you can reach. The panel previews your evasion.',
      '  Hold [Q] to see the map in 3D around the selected \'Mech. [G] cycles the move range outline. [Z] changes the height view.',
      '  Click a tile to preview the path, click again or [Space] to confirm. [J] jump mode.',
      '  Moving further builds EVASION ◆: each pip is -8% to be hit. Each attack strips one pip.',
      '{#f0a830}ATTACKING{/}  Click an enemy to target, click again or [F] to fire. [1]-[9] toggle weapons.',
      '  Hover a weapon for its hit breakdown. Rear shots hit weak rear armor.',
      '  [P] Precision Strike (Resolve): pick the location on the target doll.',
      '  Multi-Target: Shift-click a 2nd/3rd enemy to split fire; click a weapon to cycle its target.',
      '  [L] Sensor Lock (ability): strips 2 evasion pips, reveals the target; uses your attack.',
      '  [M] Melee / [D] Death From Above. Great for knocking down Unsteady targets.',
      '{#f0a830}DEFENSE{/}  [B] Brace: Guarded (-40% dmg), clears stability. Forests give cover.',
      '  [V] Vigilance (Resolve): Guarded + Entrenched. [R] Reserve: act one phase later.',
      '{#f0a830}HEAT{/}  Weapons and jumping generate heat. Over 75%: overheating damage.',
      '  At 100% your \'Mech shuts down and is easy to hit. Water helps cooling.',
      '{#f0a830}INITIATIVE{/}  Lights act in phase 4, mediums 3, heavies 2, assaults 1.',
      '{#f0a830}VIEW{/}  Arrows/wheel pan · [C] center · [Z] elevation · [I] inspect · [Tab] next unit · [+/-] speed',
    ];
    const w = 94, h = lines.length + 5, x = MX + VW - w / 2, y = MY + 4;
    ui.panel(x, y, w, h, 'FIELD MANUAL', { fg: C.borderHi, bg: '#0a1016', style: 'double' });
    lines.forEach((l, i) => d.ctext(x + 2, y + 2 + i, l, C.text));
    if (ui.button(x + w / 2 - 5, y + h - 2, 'Close', { key: 'Escape' }) || ui.anyKey() || ui.inp.clicked) this.showHelp = false;
  }

  /** Full-size portrait of a unit with per-location damage, opened with [I]. */
  drawInspect(ui: UI): void {
    const d = ui.d, u = this.inspect!, b = this.b;
    const art = portraitOf(u.frame);
    const [aw, ah] = art ? portraitSize(art) : [30, 6];
    const w = Math.max(76, aw + 46), h = Math.max(ah, 16) + 7;
    const x = MX + VW - (w >> 1), y = MY + Math.max(1, (VH - h) >> 1);
    const side = SIDE(u.team);
    ui.panel(x, y, w, h, '', { fg: side === 0 ? '#3a9ac0' : '#c04a3a', bg: '#070a0e', style: 'double' });
    const who = u.team === 0 && u.pilot ? `${u.pilot.callsign.toUpperCase()} · ` : '';
    d.text(x + 2, y + 1, `${this.glyphOf(u)}`, side === 0 ? (u.pilot?.color ?? C.player) : C.enemy, undefined, 99, true);
    if (u.team === 0 && u.pilot) d.text(x + 5, y + 1, u.pilot.sigil, u.pilot.color);
    d.text(x + 7, y + 1, `${who}${frameTitle(u.frame)}`, C.bright, undefined, w - 10, true);
    d.text(x + w - 2 - classTag(u.frame).length, y + 1, classTag(u.frame), C.dim);
    let hov: string | null = null;
    if (art) drawPortrait(d, art, x + 2, y + 3, { frame: u.frame, ui, onHover: (l) => { hov = l; } });
    else d.text(x + 2, y + 4, 'No portrait for this unit.', C.faint);
    // Per-location readout
    const rx = x + aw + 5;
    d.text(rx, y + 3, 'LOCATION        ARMOR   STRUCT', C.faint);
    const locs = u.frame.kind === 'mech' ? ['HD', 'CT', 'LT', 'RT', 'LA', 'RA', 'LL', 'RL'] : Object.keys(u.frame.maxStruct);
    locs.forEach((l, i) => {
      const f = u.frame, st = f.struct[l] ?? 0;
      const a = (f.armor[l] ?? 0) + (f.armor[l + 'R'] ?? 0), ma = (f.maxArmor[l] ?? 0) + (f.maxArmor[l + 'R'] ?? 0);
      const col = st <= 0 ? '#6a3030' : hov === l ? C.bright : C.text;
      d.text(rx, y + 4 + i, locName(l).padEnd(15), col);
      d.text(rx + 16, y + 4 + i, st <= 0 ? 'DESTROYED' : `${a}/${ma}`.padStart(7), st <= 0 ? '#a04030' : healthColor(a / Math.max(1, ma)));
      if (st > 0) d.text(rx + 25, y + 4 + i, `${st}/${f.maxStruct[l]}`.padStart(7), healthColor(st / Math.max(1, f.maxStruct[l])));
    });
    const ws = b.weaponsOf(u).map((wc) => item(wc.id).short);
    wrap(`Weapons: ${ws.join(' ') || 'none'}`, w - aw - 8).slice(0, 3).forEach((l, i) => d.text(rx, y + 5 + locs.length + i, l, C.dim));
    if (hov) ui.setTip(locTip(u.frame, hov));
    d.text(x + 2, y + h - 2, '[I] / [Esc] / click to close', C.faint);
    if (ui.key('i') || ui.key('Escape') || ui.inp.clicked) this.inspect = null;
  }

  drawWithdraw(ui: UI): void {
    const d = ui.d;
    const w = 54, h = 8, x = MX + VW - w / 2, y = MY + 12;
    ui.panel(x, y, w, h, 'WITHDRAW?', { fg: C.red, bg: '#140a0a', style: 'double' });
    d.ctext(x + 2, y + 2, 'Call the dropship? Extraction takes 2 rounds.', C.text);
    d.ctext(x + 2, y + 3, '{#e8503a}The contract will be failed.{/}', C.text);
    if (ui.button(x + 4, y + 5, 'Withdraw', { key: 'y' })) { this.b.withdraw(); this.pull(); this.confirmWithdraw = false; }
    if (ui.button(x + 30, y + 5, 'Keep fighting', { key: 'Escape' })) this.confirmWithdraw = false;
  }

  drawResult(ui: UI): void {
    const d = ui.d, b = this.b;
    const win = b.result === 'win';
    const w = 64;
    const obs = this.rt.objectives;
    // On a loss or withdrawal anything still open has failed: keep the side panel in step with this screen
    if (!win) for (const o of obs) if (o.status === 'active') o.status = 'failed';
    // Objectives wrap rather than run past the modal's edge
    const rows = obs.flatMap((o) => wrap(o.text, w - 8).map((l, j) => ({ o, l, first: j === 0 })));
    const h = 12 + rows.length;
    const x = MX + VW - w / 2, y = MY + 8;
    ui.panel(x, y, w, h, '', { fg: win ? C.green : C.red, bg: '#080c10', style: 'double' });
    const title = win ? 'MISSION SUCCESS' : b.result === 'withdraw' ? 'WITHDRAWN' : 'MISSION FAILED';
    d.text(x + Math.floor((w - title.length) / 2), y + 2, title, win ? C.green : C.red, undefined, 99, true);
    rows.forEach(({ o, l, first }, i) => {
      const mark = o.status === 'done' ? '{#6ad46a}■{/}' : o.status === 'failed' || !win ? '{#e8503a}✕{/}' : '{#6d7f8a}□{/}';
      d.ctext(x + 3, y + 4 + i, `${first ? mark : ' '} ${l}`, o.primary ? C.text : C.dim, undefined, w - 6);
    });
    const yy = y + 5 + rows.length;
    const kills = this.rt.enemyUnits.filter((u) => !u.alive && !u.fled).length;
    const lost = this.rt.playerUnits.filter((u) => !u.alive).length;
    d.ctext(x + 3, yy, `Rounds: {#f2f6f8}${b.round}{/}   Enemy destroyed: {#6ad46a}${kills}{/}   Units lost: {#e8503a}${lost}{/}`, C.dim);
    if (ui.button(x + w / 2 - 8, y + h - 2, 'CONTINUE', { key: 'Enter', style: 'block', w: 16, center: true })) this.onDone(this.rt);
  }
}

import { frameTons } from '../game/frame';
import { TerrainLab } from './terrainlab';
function frameTonsOf(u: Unit): number { return frameTons(u.frame); }
const DOLL_H = 10;
const ELEV_MODES = ['Blocks', 'Topo', 'Shading', 'Tint', 'Numbers'] as const;
type ElevMode = typeof ELEV_MODES[number];
const ELEV_HELP: Record<string, string> = {
  Blocks: 'raised ground and crags are solid blocks; a dark face marks every drop to the south',
  Topo: 'one shade per height band (lighter = higher), contour lines on the edges, orange double lines = cliff',
  Shading: 'brighter ground is higher; dark edges mark a drop',
  Tint: 'colour bands: blue 0, green 1, yellow 2, red 3',
  Numbers: 'each tile shows its height 0-3',
};
const DOLL_H_PLUS = 11;
const RANGE_LABEL = { off: 'OFF', line: 'LINE', rim: 'RIM', fill: 'FILL' } as const;
void rgb; void hex; void Display;
