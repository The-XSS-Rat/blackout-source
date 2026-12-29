// Client helpers for hero powers: button state, what must still be picked, the news lines and error texts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { powerNeed, powerNews, powerState } from '../../src/client/power.ts';
import { errText } from '../../src/client/api.ts';
import { testContent } from '../helpers.ts';

const content = testContent();
const hero = (id: string) => content.heroes.get(id)!;
const open = { used: false, stars: 5, queued: 1, mates: 2, assets: 3 };

test('powerNeed: boost wants a queued fix, giveStars a teammate, fortify an asset, the rest nothing', () => {
  assert.equal(powerNeed({ e: 'boost', n: 10 }), 'qid');
  assert.equal(powerNeed({ e: 'giveStars', n: 1 }), 'seat');
  assert.equal(powerNeed({ e: 'fortify', n: 15 }), 'asset');
  for (const e of ['drawNow', 'scry', 'gainStars'] as const) assert.equal(powerNeed({ e, n: 1 }), null);
});

test('powerState is enabled when affordable, unused and its target exists', () => {
  const s = powerState(hero('service-engineer'), open)!;
  assert.equal(s.enabled, true);
  assert.equal(s.label, 'Power · 2 ★');
  assert.match(s.title, /Service Engineer: Add 10 FIX/);
});

test('powerState is disabled, with the reason, when used, too expensive or without a target', () => {
  assert.deepEqual([powerState(hero('service-engineer'), { ...open, used: true })!.enabled, powerState(hero('service-engineer'), { ...open, used: true })!.label], [false, 'Power used']);
  const poor = powerState(hero('service-engineer'), { ...open, stars: 1 })!;
  assert.equal(poor.enabled, false);
  assert.match(poor.title, /Needs 2/);
  const none = powerState(hero('service-engineer'), { ...open, queued: 0 })!;
  assert.equal(none.enabled, false);
  assert.match(none.title, /Queue a fix first/);
  assert.equal(powerState(hero('mobility-engineer'), { ...open, queued: 0 })!.enabled, true); // drawNow needs no target
  assert.equal(powerState(hero('the-tangled-core'), { ...open, assets: 0 })!.enabled, false);
  assert.equal(powerState(undefined, open), null);
});

test('powerNews words the events for players and the Game Master', () => {
  assert.equal(powerNews('heroActiveUsed', 'Kestrel', hero('service-engineer'), {}), 'Kestrel used Service Engineer: +10 FIX on a queued fix');
  assert.equal(powerNews('heroActiveUsed', 'Nimbus', hero('network-operator'), {}), 'Nimbus used Network Operator: looked at the top 3 cards of the deck');
  assert.equal(powerNews('gmHeroActiveUsed', '', hero('the-tangled-core'), { asset: 'API server' }), `The Game Master used ${hero('the-tangled-core').name}: +15 SNAG this round on API server`);
  assert.equal(powerNews('gmHeroActiveUsed', '', hero('the-perfect-storm'), {}), `The Game Master used ${hero('the-perfect-storm').name}: gained 4 ★`);
  assert.equal(powerNews('gearEquipped', 'x', undefined, {}), null);
});

test('the new error codes have friendly texts', () => {
  for (const code of ['active_used', 'bad_target']) assert.notEqual(errText(code), errText('nonsense_code'), code);
});
