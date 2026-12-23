// Mech Lab bulk loadout checks: restore stock, strip all, copy between variants.
import { newMechFrame, applyLoadout, stripLoadout, validate } from '../src/game/frame';
import { chassis } from '../src/data/mechs';

let fails = 0;
const ok = (cond: boolean, msg: string) => { if (!cond) { fails++; console.log('FAIL', msg); } else console.log('ok  ', msg); };
const sig = (f: { items: { id: string; loc: string }[] }) => f.items.map((i) => `${i.id}@${i.loc}`).sort().join(' ');

// Strip all returns every live part to storage and drops destroyed ones
const f = newMechFrame('JR7-D');
f.items[0].dead = true;
const n = f.items.length;
const inv: Record<string, number> = {};
stripLoadout(f, inv);
ok(f.items.length === 0, 'strip empties the frame');
ok(Object.values(inv).reduce((a, b) => a + b, 0) === n - 1, 'strip returns live parts, discards the destroyed one');
const armorBefore = JSON.stringify(newMechFrame('JR7-D').maxArmor);
ok(JSON.stringify(f.maxArmor) === armorBefore, 'strip keeps armor');

// Restore stock with everything in storage
const ch = chassis('JR7-D');
inv['ML'] = (inv['ML'] ?? 0) + 1; // replace the destroyed laser
for (const k in f.maxArmor) f.maxArmor[k] = 0;
let r = applyLoadout(f, ch.stockItems, inv, ch.stockArmor);
ok(r.missing.length === 0 && r.unfit.length === 0, 'stock restores fully from storage');
ok(sig(f) === sig({ items: ch.stockItems }), 'stock loadout matches the chassis');
ok(JSON.stringify(f.maxArmor) === JSON.stringify(ch.stockArmor), 'stock armor restored');
ok(Object.values(inv).every((v) => v === 0), 'storage used exactly');
ok(validate(f).every((p) => p.severity !== 'error'), 'restored frame validates');

// Missing parts are reported, not invented
const g = newMechFrame('JR7-D');
const inv2: Record<string, number> = {};
stripLoadout(g, inv2);
inv2['ML'] = 1;
r = applyLoadout(g, ch.stockItems, inv2, ch.stockArmor);
ok(r.missing.filter((id) => id === 'ML').length === 3, 'three of four medium lasers reported missing');
ok(g.items.filter((i) => i.id === 'ML').length === 1, 'the one in storage is installed');

// Parts already in place stay (including a damaged one), others go to storage
const h = newMechFrame('JR7-D');
h.items.find((i) => i.id === 'ML')!.dead = true;
h.items.push({ id: 'HS', loc: 'CT' });
const inv3: Record<string, number> = {};
r = applyLoadout(h, ch.stockItems, inv3, ch.stockArmor);
ok(r.missing.length === 0 && h.items.some((i) => i.dead), 'matching damaged part stays for the repair crew');
ok(inv3['HS'] === 1 && Object.keys(inv3).length === 1, 'extra heat sink goes to storage');

// Copy across variants: what doesn't fit stays in storage
const a = newMechFrame('LCT-1M'), b = newMechFrame('LCT-1V');
const inv4: Record<string, number> = {};
for (const it of a.items) inv4[it.id] = (inv4[it.id] ?? 0) + 1;
r = applyLoadout(b, a.items, inv4, a.maxArmor);
ok(r.unfit.includes('LRM5'), 'LRM5 does not fit the LCT-1V arms');
ok(b.items.every((it) => it.id !== 'LRM5'), 'no LRM5 mounted on the 1V');
ok((inv4['MG'] ?? 0) === 2, "the 1V's machine guns went to storage");

// With empty storage, parts that can't fit are 'unfit', never 'missing' (so never offered for sale)
const a2 = newMechFrame('LCT-1M'), b2 = newMechFrame('LCT-1V');
r = applyLoadout(b2, a2.items, {}, a2.maxArmor);
ok(r.unfit.includes('LRM5') && !r.missing.includes('LRM5'), 'unmountable LRM5 not listed as missing');

// Parts competing for one hardpoint: only as many reported missing as can mount
const k2 = newMechFrame('CPLT-K2'), c1 = newMechFrame('CPLT-C1');
stripLoadout(k2, {});
r = applyLoadout(k2, c1.items, {}, c1.maxArmor);
ok(r.missing.filter((id) => id === 'ML').length === 2 && r.unfit.filter((id) => id === 'ML').length === 2, 'K2 gets 2 ML missing + 2 unfit from a C1 copy');
ok(k2.items.length === 0, 'no placeholders left in the frame');

// Over-maximum armor is clamped
const big = newMechFrame('JR7-D');
const huge: Record<string, number> = {}; for (const k in big.maxArmor) huge[k] = 999;
applyLoadout(big, big.items.map((i) => ({ id: i.id, loc: i.loc })), {}, huge);
ok(validate(big).every((p) => !/armor exceeds/.test(p.text)), 'armor clamped to the maximum');

if (fails) { console.log(`${fails} failed`); process.exit(1); }
console.log('all passed');
