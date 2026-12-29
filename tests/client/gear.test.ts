// Client helpers for gear and infrastructure: which cards go in a slot, the action sent, the toasts and error texts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GEAR_SLOTS, slotAction, slotKind, slotNews, slotsFull } from '../../src/client/gear.ts';
import { errText } from '../../src/client/api.ts';
import { gearTitle } from '../../src/client/cards.ts';
import { testContent } from '../helpers.ts';

const content = testContent();
const def = (id: string) => content.cards.get(id)!;

test('only gear and infrastructure go into a slot', () => {
  assert.equal(slotKind(def('field-engineers-toolkit')), 'equip');
  assert.equal(slotKind(def('flaky-power-supply')), 'install');
  assert.equal(slotKind(def('topology-discovery')), null);
  assert.equal(slotKind(undefined), null);
});

test('slotsFull flips at GEAR_SLOTS', () => {
  const c = (i: number) => ({ iid: `x${i}`, defId: 'field-engineers-toolkit' });
  assert.equal(slotsFull(undefined), false);
  assert.equal(slotsFull(Array.from({ length: GEAR_SLOTS - 1 }, (_, i) => c(i))), false);
  assert.equal(slotsFull(Array.from({ length: GEAR_SLOTS }, (_, i) => c(i))), true);
});

test('slotAction builds the engine actions, with replace only when given', () => {
  assert.deepEqual(slotAction('equip', 'p1'), { t: 'equip', iid: 'p1' });
  assert.deepEqual(slotAction('equip', 'p1', 'p2'), { t: 'equip', iid: 'p1', replace: 'p2' });
  assert.deepEqual(slotAction('install', 'g1', 'g2'), { t: 'gmInstall', iid: 'g1', replace: 'g2' });
});

test('toasts for the gear events and friendly texts for the gear errors', () => {
  assert.equal(slotNews('gearEquipped', 'Kestrel', 'Field Engineers Toolkit'), 'Kestrel equipped Field Engineers Toolkit');
  assert.equal(slotNews('infraInstalled', '', 'Flaky Power Supply'), 'The Game Master added a root cause: Flaky Power Supply');
  assert.equal(slotNews('turnEnded', 'x', 'y'), null);
  for (const code of ['slots_full', 'off_colour', 'not_allowed', 'not_enough_stars']) {
    assert.notEqual(errText(code), errText('no_such_code'), code);
  }
});

test('the equipped-chip tooltip carries the name, rarity, effects and description', () => {
  const t = gearTitle(def('field-engineers-toolkit'));
  assert.ok(t.includes(def('field-engineers-toolkit').name) && t.includes('normal') && t.includes('+3 FIX') && t.includes(def('field-engineers-toolkit').does));
});
