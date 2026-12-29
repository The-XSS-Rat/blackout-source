import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRawContent } from '../../src/content/load.ts';
import { validateContent } from '../../src/content/schema.ts';
import { colourOf } from '../../src/rules/types.ts';
import type { GearDef } from '../../src/rules/types.ts';
import { testContent } from '../helpers.ts';

type Raw = ReturnType<typeof readRawContent>;
type Obj = Record<string, any>;

function raw(): Raw {
  return structuredClone(readRawContent('content'));
}

function expectFail(r: Raw, id: string): string[] {
  const res = validateContent(r);
  assert.equal(res.ok, false);
  if (res.ok) throw new Error('unreachable');
  assert.ok(
    res.errors.some((e) => e.includes(id)),
    `no error mentions ${id}: ${res.errors.join(' | ')}`,
  );
  return res.errors;
}

test('starter content loads', () => {
  const c = testContent();
  const all = [...c.cards.values()];
  assert.ok(all.filter((x) => x.side === 'player').length >= 15);
  assert.ok(all.filter((x) => x.side === 'gm').length >= 12);
  const ids = c.recipes.map((r) => r.id);
  assert.ok(ids.includes('end-to-end-service-restore'));
  assert.ok(ids.includes('switching-loop-meltdown'));
  assert.equal(c.boards.length, 2);
  assert.equal(validateContent(readRawContent('content')).ok, true);
});

test('rejects duplicate ids', () => {
  const r = raw();
  (r.cards[1] as Obj).id = (r.cards[0] as Obj).id;
  expectFail(r, (r.cards[0] as Obj).id);
});

test('rejects fixPower range min > max', () => {
  const r = raw();
  const loadBalancerRebalance = r.cards.find((c) => (c as Obj).id === 'load-balancer-rebalance') as Obj;
  loadBalancerRebalance.fixPower = [70, 40];
  expectFail(r, 'load-balancer-rebalance');
});

test('rejects recipe result not cheaper than parts', () => {
  const r = raw();
  const result = r.cards.find((c) => (c as Obj).id === 'end-to-end-service-restore') as Obj;
  result.cost = 7;
  expectFail(r, 'end-to-end-service-restore');
});

test('rejects unknown recipe part', () => {
  const r = raw();
  (r.recipes[0] as Obj).parts = ['load-balancer-rebalance', 'no-such-card', 'synthetic-monitor'];
  const errs = expectFail(r, 'end-to-end-service-restore');
  assert.ok(errs.some((e) => e.includes('no-such-card')));
});

test('rejects bad ref', () => {
  const r = raw();
  (r.cards.find((c) => (c as Obj).id === 'synthetic-monitor') as Obj).ref = 'RFC79';
  expectFail(r, 'synthetic-monitor');
});

test('rejects board with an access asset not linked to an edge asset', () => {
  const r = raw();
  const small = r.boards.find((b) => (b as Obj).id === 'small') as Obj;
  small.links = small.links.filter((l: string[]) => !l.includes('api') || l.includes('directory'));
  expectFail(r, 'small');
});

test('rejects boards leaving a player count uncovered', () => {
  const r = raw();
  const large = r.boards.find((b) => (b as Obj).id === 'large') as Obj;
  large.minPlayers = 8;
  const errs = expectFail(r, '6');
  assert.ok(errs.some((e) => e.includes('player count')));
});

test('rejects non-numeric balance key', () => {
  const r = raw();
  (r.balance as Obj).handLimit = 'seven';
  expectFail(r, 'handLimit');
});

test('rejects gmBudgetAt5 outside 5-60 and intermediate other than 100/100', () => {
  const r = raw();
  ((r.balance as Obj).scaling as Obj).gmBudgetAt5 = 61;
  expectFail(r, 'gmBudgetAt5');
  const r2 = raw();
  ((r2.balance as Obj).scaling as Obj).byDifficulty.intermediate.hpPct = 95;
  expectFail(r2, 'intermediate');
  const r3 = raw();
  ((r3.balance as Obj).scaling as Obj).byDifficulty.intermediate.gmBudgetPct = 99;
  expectFail(r3, 'intermediate');
});

test('rejects a rare card above the rarity cap', () => {
  const r = raw();
  const syntheticMonitor = r.cards.find((c) => (c as Obj).id === 'synthetic-monitor') as Obj;
  syntheticMonitor.rarity = 'rare';
  syntheticMonitor.fixPower = [30, 95];
  const errs = expectFail(r, 'synthetic-monitor');
  assert.ok(errs.some((e) => e.includes('rarity')));
});

test('rejects an ultra card whose damage is above the cap', () => {
  const r = raw();
  const syntheticMonitor = r.cards.find((c) => (c as Obj).id === 'synthetic-monitor') as Obj;
  syntheticMonitor.rarity = 'ultra';
  syntheticMonitor.dmg = 40;
  expectFail(r, 'synthetic-monitor');
});

test('rejects a snag above the rarity cap', () => {
  const r = raw();
  const awareness = r.cards.find((c) => (c as Obj).id === 'crowded-channel') as Obj;
  awareness.rarity = 'rare';
  awareness.snagPower = [5, 60];
  expectFail(r, 'crowded-channel');
});

test('rejects a missing rarity', () => {
  const r = raw();
  delete (r.cards.find((c) => (c as Obj).id === 'synthetic-monitor') as Obj).rarity;
  const errs = expectFail(r, 'synthetic-monitor');
  assert.ok(errs.some((e) => e.includes('rarity')));
});

test('rejects a tier and kind with a non-normal card but no normal card', () => {
  const r = raw();
  // Make every intermediate player fix non-normal, however many the catalogue holds.
  const group = r.cards.filter((c) => (c as Obj).side === 'player' && (c as Obj).kind === 'fix' && (c as Obj).tier === 'intermediate') as Obj[];
  assert.ok(group.length > 0);
  for (const c of group) c.rarity = 'rare';
  const errs = expectFail(r, 'intermediate');
  assert.ok(errs.some((e) => e.includes('no normal')));
});

test('rejects an illegal starter deck', () => {
  const r = raw() as unknown as Obj;
  r.starters.player['service-engineer'] = r.starters.player['service-engineer'].slice(0, 29);
  const errs = expectFail(r as unknown as Raw, 'starters');
  assert.ok(errs.some((e) => e.includes('deck_size')));
});

test('rejects a starter naming an unknown card', () => {
  const r = raw() as unknown as Obj;
  r.starters.gm['the-tangled-core'][0] = 'no-such-card';
  expectFail(r as unknown as Raw, 'no-such-card');
});

// --- decimals would crash live dice: whole numbers only (except three balance multipliers) ---
const card = (r: Raw, id: string): Obj => r.cards.find((c) => (c as Obj).id === id) as Obj;

test('rejects decimals in fix numbers: fixPower range, dmg, cost', () => {
  for (const [field, value] of [['fixPower', [30.5, 60]], ['fixPower', [30, 60.5]], ['dmg', 20.5], ['cost', 1.5]] as const) {
    const r = raw();
    card(r, 'synthetic-monitor')[field] = value;
    expectFail(r, 'synthetic-monitor');
  }
});

test('rejects decimals in snag numbers: def range, duration', () => {
  for (const [field, value] of [['snagPower', [10.5, 30]], ['snagPower', [10, 30.2]], ['duration', 1.5]] as const) {
    const r = raw();
    card(r, 'broadcast-storm')[field] = value;
    expectFail(r, 'broadcast-storm');
  }
});

test('rejects decimals in counter fixMinus, repair heal, both resource gain forms', () => {
  const cases: Array<[string, string, unknown]> = [
    ['packet-loss', 'fixMinus', 10.5],
    ['the-fault-returns', 'heal', 12.5],
    ['traffic-surge', 'gain', 2.5],
    ['rent-spare-bandwidth', 'gain', [1, 2.5]],
  ];
  for (const [id, field, value] of cases) {
    const r = raw();
    card(r, id)[field] = value;
    expectFail(r, id);
  }
});

test('rejects decimal baseHp and board player counts', () => {
  let r = raw();
  ((r.boards[0] as Obj).assets[0] as Obj).baseHp = 40.5;
  expectFail(r, 'baseHp');
  r = raw();
  (r.boards[0] as Obj).maxPlayers = 5.5;
  expectFail(r, 'small');
});

test('rejects a decimal balance value, but allows decimals in the three multipliers', () => {
  let r = raw();
  (r.balance as Obj).handLimit = 7.5;
  expectFail(r, 'handLimit');
  r = raw();
  (r.balance as Obj).critHitBonus = 50.5;
  expectFail(r, 'critHitBonus');
  r = raw();
  Object.assign(r.balance as Obj, { matchDamageMult: 1.3, critDamageMult: 2.5, offDomainSnagFactor: 0.4 });
  assert.equal(validateContent(r).ok, true);
});

// --- combo cards are tied to recipes ---
test('rejects a combo card that no recipe builds', () => {
  const r = raw();
  r.recipes = r.recipes.filter((x) => (x as Obj).result !== 'full-radio-retune');
  expectFail(r, 'full-radio-retune');
});

test('rejects a combo card built by two recipes', () => {
  const r = raw();
  const first = r.recipes.find((x) => (x as Obj).result === 'full-radio-retune') as Obj;
  r.recipes.push({ ...structuredClone(first), id: 'second-way' });
  const errs = expectFail(r, 'full-radio-retune');
  assert.ok(errs.some((e) => e.includes('exactly one recipe')));
});

test('rejects a player recipe whose result is not a combo', () => {
  const r = raw();
  const rec = r.recipes.find((x) => (x as Obj).result === 'full-radio-retune') as Obj;
  card(r, 'full-radio-retune').kind = 'fix';
  const errs = expectFail(r, rec.id);
  assert.ok(errs.some((e) => e.includes('kind combo')));
});

test("schema rejects rarity 'common'", () => {
  const r = raw();
  card(r, 'synthetic-monitor').rarity = 'common';
  const errs = expectFail(r, 'synthetic-monitor');
  assert.ok(errs.some((e) => e.includes('rarity')));
});

test('rejects a card with copies', () => {
  const r = raw();
  card(r, 'synthetic-monitor').copies = 3;
  const errs = expectFail(r, 'synthetic-monitor');
  assert.ok(errs.some((e) => e.includes('copies')));
});

// The best normal beginner fix caps what a rare may print.
// True when no error names the card (other starter-deck errors may remain after a rarity change).
const cardOk = (r: Raw, id: string): boolean => {
  const res = validateContent(r);
  return res.ok || !res.errors.some((e) => e.includes(`card ${id}:`));
};

function beginnerBaseline(r: Raw): { fixPower: number; dmg: number } {
  const normals = r.cards.map((c) => c as Obj).filter((c) => c.kind === 'fix' && c.tier === 'beginner' && c.rarity === 'normal');
  return { fixPower: Math.max(...normals.map((c) => c.fixPower[1])), dmg: Math.max(...normals.map((c) => c.dmg)) };
}

test('rare FIX at baseline+10 passes, +11 fails', () => {
  const ok = raw();
  const base = beginnerBaseline(ok);
  const x = card(ok, 'synthetic-monitor');
  x.rarity = 'rare';
  x.fixPower = [30, base.fixPower + 10];
  assert.ok(cardOk(ok, 'synthetic-monitor'));
  const bad = raw();
  const y = card(bad, 'synthetic-monitor');
  y.rarity = 'rare';
  y.fixPower = [30, base.fixPower + 11];
  expectFail(bad, 'synthetic-monitor');
});

test('ultra DMG at x1.5 passes, above fails', () => {
  const ok = raw();
  const base = beginnerBaseline(ok);
  const x = card(ok, 'synthetic-monitor');
  x.rarity = 'ultra';
  x.dmg = base.dmg * 1.5;
  assert.ok(cardOk(ok, 'synthetic-monitor'), JSON.stringify(validateContent(ok)));
  const bad = raw();
  const y = card(bad, 'synthetic-monitor');
  y.rarity = 'ultra';
  y.dmg = base.dmg * 1.5 + 1;
  expectFail(bad, 'synthetic-monitor');
});

test('keywords: valid ones are stored on the card', () => {
  const c = testContent();
  assert.deepEqual(c.cards.get('synthetic-monitor')!.keywords, [{ k: 'probe' }]);
  assert.deepEqual(c.cards.get('long-dns-lifetime')!.keywords, [{ k: 'lasting' }]);
});

test('rejects bypass on a rare', () => {
  const r = raw();
  const x = card(r, 'sticky-session-repair');
  x.keywords = [{ k: 'bypass' }];
  const errs = expectFail(r, 'sticky-session-repair');
  assert.ok(errs.some((e) => e.includes('bypass')));
  x.rarity = 'ultra';
  x.fixPower = [30, 40];
  x.dmg = 10;
  assert.ok(cardOk(r, 'sticky-session-repair'), JSON.stringify(validateContent(r)));
});

test('rejects a player keyword on a snag, and a GM keyword on a fix', () => {
  let r = raw();
  card(r, 'broadcast-storm').keywords = [{ k: 'probe' }];
  expectFail(r, 'broadcast-storm');
  r = raw();
  card(r, 'synthetic-monitor').keywords = [{ k: 'lasting' }];
  expectFail(r, 'synthetic-monitor');
});

test('rejects two keywords on a normal, duplicates and a bad chain n', () => {
  let r = raw();
  card(r, 'synthetic-monitor').keywords = [{ k: 'probe' }, { k: 'hop' }];
  expectFail(r, 'synthetic-monitor');
  r = raw();
  const x = card(r, 'sticky-session-repair');
  x.keywords = [{ k: 'hop' }, { k: 'hop' }];
  expectFail(r, 'sticky-session-repair');
  for (const n of [0, 21, 2.5, undefined]) {
    r = raw();
    card(r, 'synthetic-monitor').keywords = [{ k: 'chain', n }];
    expectFail(r, 'chain');
  }
  r = raw();
  card(r, 'synthetic-monitor').keywords = [{ k: 'chain', n: 20 }];
  assert.equal(validateContent(r).ok, true);
});

// --- heroes ---
const hero = (r: Raw, id: string): Obj => r.heroes.find((h) => (h as Obj).id === id) as Obj;

test('rejects a player hero with three colours and a GM hero with two', () => {
  const r = raw();
  hero(r, 'service-engineer').colours = ['web', 'addressing', 'cloud'];
  hero(r, 'the-tangled-core').colours = ['web', 'routing'];
  const errs = expectFail(r, 'service-engineer');
  assert.ok(errs.some((e) => e.includes('the-tangled-core') && e.includes('colours')));
});

test('rejects repeated colours on a hero', () => {
  const r = raw();
  hero(r, 'service-engineer').colours = ['web', 'web'];
  expectFail(r, 'distinct');
});

test('rejects malformed effects and instants', () => {
  for (const mutate of [
    (h: Obj) => { h.passive = [{ e: 'fixPower', n: 0 }]; },
    (h: Obj) => { h.passive = [{ e: 'fixPower', n: 1.5 }]; },
    (h: Obj) => { h.passive = [{ e: 'teleport', n: 1 }]; },
    (h: Obj) => { h.passive = [{ e: 'fixPower', n: 1, domain: 'moon' }]; },
    (h: Obj) => { h.passive = [{ e: 'draw', n: 1, domain: 'web' }]; },
    (h: Obj) => { h.passive = []; },
    (h: Obj) => { h.active.instant = { e: 'boost', n: 0 }; },
    (h: Obj) => { h.active.instant = { e: 'fortify', n: 5 }; },
    (h: Obj) => { h.active.cost = 4; },
  ]) {
    const r = raw();
    mutate(hero(r, 'service-engineer'));
    expectFail(r, 'service-engineer');
  }
});

test('rejects a hero without a starter deck, and a starter for an unknown hero', () => {
  const r = raw() as unknown as Obj;
  delete r.starters.player['mobility-engineer'];
  expectFail(r as unknown as Raw, 'mobility-engineer');
  const r2 = raw() as unknown as Obj;
  r2.starters.gm['nobody'] = r2.starters.gm['the-tangled-core'];
  expectFail(r2 as unknown as Raw, 'nobody');
});

test('rejects a hero id that is also a card id', () => {
  const r = raw();
  hero(r, 'service-engineer').id = 'synthetic-monitor';
  expectFail(r, 'synthetic-monitor');
});

test('a starter with an off-colour card is rejected', () => {
  const r = raw() as unknown as Obj;
  r.starters.player['service-engineer'][0] = 'change-the-channel';
  expectFail(r as unknown as Raw, 'off_colour');
});

// --- effect and instant lookups must not trust inherited property names ---
import { effectProblem, instantProblem } from '../../src/content/schema-heroes.ts';

test('effectProblem and instantProblem reject inherited names and malformed input without throwing', () => {
  for (const e of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    for (const fn of [effectProblem, instantProblem]) {
      let res: string | null = null;
      assert.doesNotThrow(() => { res = fn({ e, n: 1, x: 1 }); }, `${fn.name} ${e}`);
      assert.equal(typeof res, 'string', `${fn.name} ${e}`);
    }
  }
  for (const fn of [effectProblem, instantProblem]) {
    const name = fn === effectProblem ? 'fixPower' : 'boost';
    for (const bad of [{ e: name }, { e: name, n: -1 }, { e: name, n: 0 }, 'fixPower', null, 5, [], { e: 5, n: 1 }, { n: 1 }]) {
      assert.equal(typeof fn(bad), 'string', `${fn.name} ${JSON.stringify(bad)}`);
    }
  }
});

test('validateContent returns errors, not exceptions, for inherited names in hero and card fields', () => {
  const r = raw();
  hero(r, 'service-engineer').passive = [{ e: 'constructor', n: 1 }];
  hero(r, 'the-tangled-core').active.instant = { e: '__proto__', n: 1 };
  card(r, 'synthetic-monitor').side = 'constructor';
  card(r, 'broadcast-storm').rarity = 'toString';
  assert.doesNotThrow(() => validateContent(r));
  assert.equal(validateContent(r).ok, false);
});

test('rejects a board without a core slot', () => {
  const r = raw();
  const small = r.boards.find((b) => (b as Obj).id === 'small') as Obj;
  small.assets = small.assets.filter((a: Obj) => a.zone !== 'core');
  small.links = small.links.filter((l: string[]) => !l.includes('grid'));
  const errs = expectFail(r, 'core');
  assert.ok(errs.some((e) => e.includes('core zone')));
});

test('rejects asset names with fewer than two entries for a zone and domain', () => {
  const r = raw();
  ((r.assetNames as Obj).access as Obj).cloud = ['Only one'];
  expectFail(r, 'assetNames.access.cloud');
  const r2 = raw();
  delete (r2.assetNames as Obj).core;
  expectFail(r2, 'assetNames.core');
});

test('content assetNames has at least two names per zone and domain', () => {
  const c = validateContent(raw());
  assert.ok(c.ok);
  for (const zone of ['edge', 'access', 'distribution', 'core'] as const) {
    for (const d of ['web', 'routing', 'addressing', 'wireless', 'cloud', 'cabling'] as const) {
      assert.ok(c.content.assetNames[zone][d].length >= 2, `${zone}.${d}`);
    }
  }
});

test('gear and infrastructure cards load, in the right colours', () => {
  const c = testContent();
  const gear = c.cards.get('field-engineers-toolkit')!;
  const infra = c.cards.get('flaky-power-supply')!;
  assert.equal(gear.kind, 'gear');
  assert.equal(infra.kind, 'infrastructure');
  assert.equal(colourOf(gear), null);
  assert.equal(colourOf({ ...(gear as GearDef), domain: 'web' }), 'web');
});

test('rejects a bad gear or infrastructure card', () => {
  const noEffects = raw();
  delete card(noEffects, 'field-engineers-toolkit').effects;
  assert.ok(expectFail(noEffects, 'field-engineers-toolkit').some((e) => e.includes('effects')));

  const badDomain = raw();
  card(badDomain, 'field-engineers-toolkit').domain = 'space';
  expectFail(badDomain, 'field-engineers-toolkit');

  const badEffect = raw();
  card(badEffect, 'flaky-power-supply').effects = [{ e: 'fixPower', n: 2 }]; // a player effect on GM infrastructure
  assert.ok(expectFail(badEffect, 'flaky-power-supply').some((e) => e.includes('not for')));

  const wrongSide = raw();
  card(wrongSide, 'field-engineers-toolkit').side = 'gm';
  expectFail(wrongSide, 'field-engineers-toolkit');

  const zero = raw();
  card(zero, 'field-engineers-toolkit').effects = [{ e: 'fixPower', n: 0 }];
  expectFail(zero, 'field-engineers-toolkit');
});
