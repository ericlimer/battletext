// Battle snapshots: the whole state of a fight at the start of a round, as JSON, so a reload can pick it up.
//
// Restoring rebuilds the mission from its spec (same seed, same lance), which recreates the units in the same
// order and reinstalls the mission hooks, then lays the saved state over it: the map, every unit, the battle's
// own fields (RNG state included) and the objectives. Frames and pilots are written into the objects the
// fresh mission holds, so a career lance keeps pointing at the company's own 'Mechs and MechWarriors.

import { frameStats } from '../game/frame';
import { MissionRuntime, MissionSpec, Combatant, setupMission } from './missions';

/** Battle fields that are not state: rebuilt by setupMission, or only set while an attack resolves. */
const SKIP = new Set(['map', 'rng', 'units', 'events', 'hooks', 'active', 'volley', 'critBuf', 'sayBuf', 'pendingKnock', 'volleyName']);
const TYPED: Record<string, new (a: number[]) => ArrayLike<number>> = { Uint8Array, Int16Array, Float32Array, Float64Array, Int32Array, Uint16Array };

function replacer(this: unknown, _k: string, v: unknown): unknown {
  if (v instanceof Set) return { $S: [...v] };
  if (v instanceof Map) return { $M: [...v] };
  if (ArrayBuffer.isView(v)) return { $T: v.constructor.name, d: Array.from(v as unknown as ArrayLike<number>) };
  if (typeof v === 'number' && !isFinite(v)) return { $N: String(v) };
  return v;
}
function reviver(_k: string, v: any): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  if ('$S' in v) return new Set(v.$S);
  if ('$M' in v) return new Map(v.$M);
  if ('$T' in v) return new (TYPED[v.$T] ?? Float64Array)(v.d);
  if ('$N' in v) return Number(v.$N);
  return v;
}

/** The mission spec without its forces (those come back from the company, or from the snapshot). */
export type SpecCore = Omit<MissionSpec, 'player' | 'enemies'>;

export interface BattleSnapshot {
  v: 1;
  spec: SpecCore;
  round: number;
  /** JSON (with tagged Sets, Maps and typed arrays) of map, units, battle fields and objectives. */
  data: string;
}

/** Sets `dst`'s own keys to exactly those of `src` (keys `keep` are left alone). */
function overwrite(dst: Record<string, unknown>, src: Record<string, unknown>, keep: string[] = []): void {
  for (const k of Object.keys(dst)) if (!(k in src) && !keep.includes(k)) delete dst[k];
  for (const k of Object.keys(src)) if (!keep.includes(k)) dst[k] = src[k];
}

export function takeSnapshot(rt: MissionRuntime): BattleSnapshot {
  const b = rt.battle;
  const fields: Record<string, unknown> = {};
  for (const k of Object.keys(b)) if (!SKIP.has(k)) fields[k] = (b as any)[k];
  const units = b.units.map((u) => {
    // Stats can lag the frame (they are refreshed on crits), so keep them as they are, weapons by item index
    const { stats, ...rest } = u;
    return { ...rest, stats: { ...stats, weapons: stats.weapons.map((w) => u.frame.items.indexOf(w)) } };
  });
  const { player: _p, enemies: _e, ...spec } = rt.spec;
  void _p; void _e;
  return { v: 1, spec, round: b.round, data: JSON.stringify({ map: b.map, rngState: b.rng.state, fields, units, objectives: rt.objectives }, replacer) };
}

/** Rebuilds a mission from a snapshot. `player` are the lance's frames and pilots in deployment order
 *  (the career passes the company's own); `enemies` only for missions that were set up with explicit forces.
 *  Returns null if the snapshot doesn't fit the mission it rebuilds. */
export function restoreSnapshot(s: BattleSnapshot, player: Combatant[], enemies?: Combatant[]): MissionRuntime | null {
  if (s.v !== 1) return null;
  const d = JSON.parse(s.data, reviver);
  const rt = setupMission({ ...s.spec, player, ...(enemies ? { enemies } : {}) });
  const b = rt.battle;
  if (d.units.length !== b.units.length || d.units.some((su: any, i: number) => su.id !== b.units[i].id || su.frame.defId !== b.units[i].frame.defId)) return null;
  overwrite(b.map as any, d.map);
  b.rng.state = d.rngState >>> 0;
  for (const k of Object.keys(d.fields)) (b as any)[k] = d.fields[k];
  b.events = [];
  b.active = null;
  b.units.forEach((u, i) => {
    const su = d.units[i];
    const { frame, pilot, stats, ...rest } = su;
    overwrite(u.frame as any, frame);
    if (u.pilot && pilot) overwrite(u.pilot as any, pilot);
    overwrite(u as any, rest, ['frame', 'pilot', 'stats']);
    // Snapshots from before the after-action counters existed
    u.shotsFired ??= 0; u.shotsHit ??= 0; u.killNames ??= [];
    u.stats = { ...frameStats(u.frame), ...stats, weapons: (stats.weapons as number[]).map((j) => u.frame.items[j]).filter(Boolean) };
  });
  rt.objectives.splice(0, rt.objectives.length, ...d.objectives);
  return rt;
}
