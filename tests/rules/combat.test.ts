import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FixDef } from '../../src/rules/types.ts';
import { seededDice } from '../../src/rules/dice.ts';
import {
  effectiveSnagRange,
  resolveFix,
  previewFix,
  type FixInput,
} from '../../src/rules/combat.ts';
import { scriptedDice, testBalance } from '../helpers.ts';

function card(overrides: Partial<FixDef> = {}): FixDef {
  return {
    id: 'test-fix',
    name: 'Test fix',
    tier: 'beginner',
    rarity: 'normal',
    cost: 1,
    does: 'does a thing',
    teaches: 'teaches a thing',
    ref: 'ref',
    concept: 'concept',
    side: 'player',
    kind: 'fix',
    domain: 'web',
    fixPower: [50, 50],
    dmg: 10,
    crit: 4,
    why: { hit: 'hit', miss: 'miss' },
    ...overrides,
  };
}

function input(overrides: Partial<FixInput> = {}): FixInput {
  return {
    card: card(),
    assetDomain: 'web',
    snags: [{ snagPower: [10, 10], domain: 'web' }],
    mods: [],
    balance: testBalance(),
    ...overrides,
  };
}

test('spec worked example: crit and good match', () => {
  const result = resolveFix(input(), scriptedDice([6, 50, 10, 90]));
  assert.deepEqual(result, {
    rolls: { bonus: 6, fixPower: 50, snagPower: 10, d100: 90 },
    crit: true,
    goodMatch: true,
    hitChance: 90,
    hit: true,
    damage: 25,
    attBonus: 0,
    dmgBonus: 0,
  });
});

test('no crit, miss', () => {
  const result = resolveFix(input(), scriptedDice([3, 50, 10, 41]));
  assert.equal(result.crit, false);
  assert.equal(result.hitChance, 40);
  assert.equal(result.hit, false);
  assert.equal(result.damage, 0);
});

test('hit chance clamps to 5 at the bottom and 95 at the top', () => {
  const low = resolveFix(
    input({
      card: card({ fixPower: [0, 0] }),
      snags: [{ snagPower: [80, 80], domain: 'web' }],
    }),
    scriptedDice([0, 0, 80, 1]),
  );
  assert.equal(low.hitChance, 5);

  const high = resolveFix(
    input({
      card: card({ fixPower: [100, 100] }),
      snags: [{ snagPower: [0, 0], domain: 'web' }],
    }),
    scriptedDice([9, 100, 0, 1]),
  );
  assert.equal(high.crit, true);
  assert.equal(high.hitChance, 95);
});

test('off-domain snag counts half, any-domain counts full, total caps at snagCap', () => {
  const b = testBalance();
  assert.deepEqual(
    effectiveSnagRange([{ snagPower: [10, 20], domain: 'web' }], 'wireless', b),
    [5, 10],
  );
  assert.deepEqual(
    effectiveSnagRange([{ snagPower: [10, 20], domain: 'any' }], 'wireless', b),
    [10, 20],
  );
  assert.deepEqual(
    effectiveSnagRange(
      [
        { snagPower: [30, 40], domain: 'web' },
        { snagPower: [30, 40], domain: 'web' },
        { snagPower: [30, 40], domain: 'web' },
      ],
      'web',
      b,
    ),
    [80, 80],
  );
});

test('counter lowers FIX and floors at 0', () => {
  // fixPower range [40,60] minus 60 is [-20,0], floored to [0,0].
  // No snags, so SNAG is dice.int(0, 0).
  const result = resolveFix(
    input({ card: card({ fixPower: [40, 60] }), snags: [], mods: [{ src: 'counter', fixPower: -60 }] }),
    scriptedDice([0, 0, 0, 100]),
  );
  assert.equal(result.rolls.fixPower, 0);
  assert.equal(result.rolls.snagPower, 0);
});

test('damage rounds half up', () => {
  // 7 x 1.25 = 8.75 -> 9
  const nine = resolveFix(
    input({ card: card({ dmg: 7 }), snags: [] }),
    scriptedDice([0, 50, 0, 1]),
  );
  assert.equal(nine.goodMatch, true);
  assert.equal(nine.damage, 9);

  // 2 x 1.25 = 2.5 -> 3
  const three = resolveFix(
    input({ card: card({ dmg: 2 }), snags: [] }),
    scriptedDice([0, 50, 0, 1]),
  );
  assert.equal(three.damage, 3);
});

test('preview brackets every outcome over 2,000 seeded rolls', () => {
  const fix = input({
    card: card({ fixPower: [30, 70], dmg: 7, crit: 5, domain: 'web' }),
    assetDomain: 'web',
    snags: [
      { snagPower: [5, 15], domain: 'web' },
      { snagPower: [10, 20], domain: 'wireless' },
    ],
    mods: [{ src: 'counter', fixPower: -5 }],
  });
  const preview = previewFix(fix);
  const dice = seededDice(2026);
  for (let i = 0; i < 2000; i++) {
    const r = resolveFix(fix, dice);
    assert.ok(
      r.hitChance >= preview.hit[0] && r.hitChance <= preview.hit[1],
      `hitChance ${r.hitChance} outside [${preview.hit}]`,
    );
    if (r.damage !== 0) {
      assert.ok(
        r.damage >= preview.damage[0] && r.damage <= preview.damage[1],
        `damage ${r.damage} outside [${preview.damage}]`,
      );
    }
  }
});

// Boundaries. Defaults: FIX 50, SNAG 10 -> hit chance 40 without a crit; crit = bonus >= 4.
test('d100 equal to the hit chance hits; one above misses', () => {
  const on = resolveFix(input(), scriptedDice([3, 50, 10, 40]));
  assert.equal(on.hitChance, 40);
  assert.equal(on.hit, true);
  const over = resolveFix(input(), scriptedDice([3, 50, 10, 41]));
  assert.equal(over.hit, false);
  assert.equal(over.damage, 0);
});

test('bonus equal to crit crits; one below does not', () => {
  const on = resolveFix(input(), scriptedDice([4, 50, 10, 1]));
  assert.equal(on.crit, true);
  assert.equal(on.hitChance, 90);
  const below = resolveFix(input(), scriptedDice([3, 50, 10, 1]));
  assert.equal(below.crit, false);
  assert.equal(below.hitChance, 40);
});

test('a hit across different domains (no good match) deals unmultiplied damage', () => {
  const r = resolveFix(input({ assetDomain: 'routing', snags: [{ snagPower: [10, 10], domain: 'routing' }] }), scriptedDice([3, 50, 5, 1]));
  assert.equal(r.goodMatch, false);
  assert.equal(r.hit, true);
  assert.equal(r.damage, 10);
  // And crit without good match only doubles.
  const c = resolveFix(input({ assetDomain: 'routing' }), scriptedDice([4, 50, 10, 1]));
  assert.equal(c.goodMatch, false);
  assert.equal(c.damage, 20);
});
