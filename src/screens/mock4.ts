// THROWAWAY MOCKUP for issue #4 (multi-drop contracts). Not real game logic.
// ?mock4=board   → Argo contracts tab with a 3-drop contract selected
// ?mock4=between → the interstitial between drop 1 and drop 2

import { Screen, app } from './app';
import { UI } from '../engine/ui';
import { C, healthColor } from '../engine/color';
import { COLS, ROWS } from '../engine/display';
import { ArgoScreen, skulls } from './argo';
import { company, setCompany } from '../game/save';
import { newCompany, Contract, genContract, sys, rngOf } from '../game/company';
import { MISSION_INFO } from '../combat/missions';
import { MissionType } from '../combat/missions';
import { frameName, frameStats, repairEstimate, Frame } from '../game/frame';
import { item } from '../data/items';
import { cb, cbk } from '../engine/util';
import { simpleBar, healthPips, skillLine } from './widgets';

export interface MockStage { type: MissionType; name: string; pay: number; status: 'done' | 'next' | 'later'; }
export function chainOf(k: Contract): MockStage[] | undefined { return (k as any).chain; }

function setup(): void {
  const c = newCompany({ name: 'Grey Lanterns', commander: 'Ada Voss', callsign: 'Lantern', background: 'merc', seed: 4242, hard: false, ironman: false });
  setCompany(c);
  const r = rngOf(c);
  const board = (c.contracts[c.location] ??= []);
  const k = genContract(c, r, sys(c));
  k.type = 'ambush'; k.name = 'Supply Line'; k.diff = Math.max(3, k.diff); k.pay = 1460000;
  k.flavor = 'A Liao supply convoy is running parts to a forward base in the hills, and the base will call for help once the convoy goes quiet. Cut the line, burn the base, then hold the ground.';
  (k as any).chain = [
    { type: 'ambush', name: 'Cut the convoy', pay: 0.3, status: 'next' },
    { type: 'destroybase', name: 'Burn the depot it was feeding', pay: 0.35, status: 'later' },
    { type: 'defendbase', name: 'Hold against the counterattack', pay: 0.35, status: 'later' },
  ] as MockStage[];
  board.unshift(k);
}

export function mock4(mode: string): void {
  setup();
  const argo = new ArgoScreen();
  argo.tab = 'CONTRACTS';
  app.reset(argo);
  if (mode === 'between') app.push(new BetweenDropsScreen());
}

/** Damage a frame the way a hard first drop would. */
function bruise(m: Frame, i: number): void {
  const hits: Record<string, number>[] = [{ LT: 1, LA: 1, CT: 0.6, LL: 0.5 }, { RA: 1, RT: 0.7, CT: 0.3 }, { CT: 0.2 }, { LL: 1, RL: 0.8, LT: 0.5 }];
  const h = hits[i % hits.length];
  for (const [l, f] of Object.entries(h)) {
    m.armor[l] = Math.round((m.maxArmor[l] ?? 0) * (1 - f));
    if (f >= 1) m.struct[l] = Math.round(m.maxStruct[l] * 0.45);
  }
  if (i === 0) { const w = m.items.find((x) => item(x.id).kind === 'weapon' && x.loc === 'LA'); if (w) w.dead = true; }
  for (const it of m.items) if (item(it.id).kind === 'ammo') it.ammo = Math.floor((it.ammo ?? item(it.id).ammoShots ?? 0) * (i === 1 ? 0.15 : 0.45));
}

export class BetweenDropsScreen implements Screen {
  patched = new Set<number>();
  constructor() {
    const c = company!;
    c.lance.forEach((u, i) => { const m = c.mechs.find((x) => x.uid === u); if (m) bruise(m, i); });
    const p = c.pilots.find((x) => x.id === c.lancePilots[1]); if (p) p.injuries = 1;
  }
  render(ui: UI): void {
    const d = ui.d, c = company!;
    d.fill(0, 0, COLS, ROWS, ' ', C.text, C.bg);
    ui.header(0, 0, COLS, 'BETWEEN DROPS · SUPPLY LINE · DROP 1 OF 3 COMPLETE', C.bg, '#4aa46a');
    // Chain progress
    const stages: [string, string, string][] = [['✔', 'Ambush Convoy', 'Cut the convoy'], ['▶', 'Destroy Base', 'Burn the depot it was feeding'], ['·', 'Defend Base', 'Hold against the counterattack']];
    let x = 3;
    stages.forEach(([g, t, s], i) => {
      const col = i === 0 ? C.green : i === 1 ? C.accent : C.faint;
      d.text(x, 2, `${g} DROP ${i + 1}: ${t.toUpperCase()}`, col, undefined, 99, true);
      d.text(x, 3, s, i === 2 ? C.faint : C.dim);
      x += 40;
      if (i < 2) d.text(x - 5, 2, '──▶', C.border);
    });
    d.ctext(3, 5, `Earned so far {#f0c850}${cb(438000)}{/} + 2 salvage picks waiting   ·   Still on the table {#f0c850}${cb(1022000)}{/} + chain bonus {#f0c850}${cb(290000)}{/}`, C.dim);
    // Lance condition
    const TOP = 7;
    ui.panel(2, TOP, COLS - 4, 24, 'LANCE CONDITION · NO ARGO REPAIRS UNTIL THE CONTRACT ENDS');
    d.text(4, TOP + 1, '\'MECH', C.faint); d.text(30, TOP + 1, 'ARMOR', C.faint); d.text(53, TOP + 1, 'STRUCTURE', C.faint); d.text(76, TOP + 1, 'AMMO', C.faint); d.text(95, TOP + 1, 'LOST', C.faint); d.text(122, TOP + 1, 'PILOT', C.faint);
    let y = TOP + 3;
    c.lance.forEach((u, i) => {
      const m = c.mechs.find((x2) => x2.uid === u); if (!m) return;
      const p = c.pilots.find((x2) => x2.id === c.lancePilots[i]);
      const st = frameStats(m), e = repairEstimate(m);
      const patched = this.patched.has(i);
      const af = Math.min(1, (st.armorTotal + (patched ? Math.round(st.armorMax * 0.25) : 0)) / Math.max(1, st.armorMax));
      let sMax = 0, sNow = 0; for (const k in m.maxStruct) { sMax += m.maxStruct[k]; sNow += Math.max(0, m.struct[k]); }
      const bins = m.items.filter((it) => item(it.id).kind === 'ammo');
      const amNow = bins.reduce((a, it) => a + (it.ammo ?? 0), 0), amMax = bins.reduce((a, it) => a + (item(it.id).ammoShots ?? 0), 0);
      d.text(4, y, frameName(m), C.bright, undefined, 24, true);
      simpleBar(d, 30, y, 16, af, healthColor(af)); d.text(47, y, `${Math.round(af * 100)}%`.padStart(4), C.dim);
      if (patched) d.text(30, y + 1, '+ field patch', C.cyan);
      simpleBar(d, 53, y, 16, sNow / sMax, healthColor(sNow / sMax)); d.text(70, y, `${Math.round((sNow / sMax) * 100)}%`.padStart(4), C.dim);
      if (amMax) { simpleBar(d, 76, y, 12, amNow / amMax, amNow / amMax < 0.3 ? C.red : C.cbill); d.text(89, y, `${amNow}/${amMax}`, C.dim); } else d.text(76, y, 'energy only', C.faint);
      d.text(95, y, e.deadItems.length ? e.deadItems.map((it) => item(it.id).name).join(', ') : '—', e.deadItems.length ? C.red : C.faint, undefined, 25);
      if (p) { d.text(122, y, p.sigil, p.color); d.text(124, y, p.callsign, C.bright, undefined, 12); d.ctext(122, y + 1, healthPips(p), C.text); }
      if (p && p.injuries) d.text(130, y + 1, 'injured', C.orange);
      if (ui.button(4, y + 2, patched ? 'Patched' : 'Field patch', { style: 'plain', disabled: patched, fg: patched ? C.faint : C.accent, tip: 'Techs bolt on spare plates: +25% armor across the frame. Structure and lost components stay as they are. 1 patch per \'Mech per drop.' })) this.patched.add(i);
      if (ui.button(20, y + 2, 'Swap \'Mech', { style: 'plain', fg: C.dim, tip: 'Bring a ready \'Mech down from the Argo. The one it replaces stays damaged until the contract ends.' })) { /* mock */ }
      y += 5;
    });
    // Supplies + next drop
    const by = TOP + 25;
    ui.panel(2, by, 70, ROWS - by - 4, 'FIELD SUPPLIES');
    d.ctext(4, by + 2, `Armor patches   {#f2f6f8}${4 - this.patched.size}{/} of 4 left this drop`, C.dim);
    d.ctext(4, by + 3, `Ammo reload     bins refill to {#f2f6f8}50%{/} of capacity at the next drop`, C.dim);
    d.ctext(4, by + 4, '{#6d7f8a}Structure, lost components and injuries carry over until the contract ends.{/}', C.dim);
    ui.panel(74, by, COLS - 76, ROWS - by - 4, 'NEXT DROP');
    d.ctext(76, by + 2, `{#f0a830}■{/} Destroy Base  ${skulls(5)}  {#6d7f8a}same planet, same biome, new map{/}`, '#e8503a');
    d.ctext(76, by + 3, `Pays {#f0c850}${cb(511000)}{/} · 4 salvage shares (2 priority)`, C.dim);
    d.ctext(76, by + 4, '{#6d7f8a}Intel: the depot\'s garrison was warned when the convoy went quiet.{/}', C.dim, undefined, COLS - 80);
    if (ui.button(2, ROWS - 3, 'Withdraw: end contract, keep earnings', { key: 'Escape', tip: 'Ends the chain here. You keep drop 1\'s pay and salvage, lose the chain bonus, and take a small standing hit.' })) { /* mock */ }
    if (ui.button(COLS - 24, ROWS - 3, 'NEXT DROP', { key: 'Enter', style: 'block', w: 20, center: true })) { /* mock */ }
    void skillLine; void cbk; void MISSION_INFO;
  }
}
