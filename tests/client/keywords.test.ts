// Client helpers for keywords: badge chips and tooltips, the tags on a result, the probe news and the odds set-up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firedTags, probeNews, gmToolNews, isHop, keywordChips, oddsSetup } from '../../src/client/keywords.ts';
import { errText } from '../../src/client/api.ts';
import { keywordText } from '../../src/rules/keywords.ts';
import type { FixDef } from '../../src/rules/types.ts';
import { testContent } from '../helpers.ts';

const content = testContent();
const card = (id: string) => content.cards.get(id)!;

test('keywordChips names each keyword with a short plain explanation (n and the probe FIX filled in)', () => {
  assert.deepEqual(keywordChips(card('synthetic-monitor'), 10).map((k) => k.label), ['Probe']);
  assert.match(keywordChips(card('synthetic-monitor'), 10)[0]!.text, /\+10 FIX/);
  assert.match(keywordChips(card('synthetic-monitor'), 15)[0]!.text, /\+15 FIX/);
  assert.equal(keywordChips(card('correct-the-subnet-mask'))[0]!.label, 'Chain +4');
  assert.match(keywordChips(card('correct-the-subnet-mask'))[0]!.text, /4 more faults/);
  assert.equal(keywordChips(card('add-a-static-route'))[0]!.label, 'Hop');
  assert.match(keywordChips(card('release-idle-addresses'))[0]!.text, /2 stars/);
  assert.equal(keywordChips(card('anycast-failover'))[0]!.label, 'Bypass');
  assert.deepEqual(keywordChips(card('ping-test')), []);
});

test('every keyword has a name and a short tooltip text', () => {
  for (const kw of [{ k: 'probe' }, { k: 'chain', n: 3 }, { k: 'hop' }, { k: 'reclaim' }, { k: 'bypass' }] as const) {
    const t = keywordText(kw);
    assert.ok(t.name.length > 2 && t.text.length > 20 && t.text.length < 200, kw.k);
  }
});

test('firedTags lists what fired and the probe that helped, and ignores unknown names', () => {
  assert.deepEqual(firedTags(['probe', 'chain', 'nope'], []).map((k) => k.k), ['probe', 'chain']);
  const t = firedTags(['reclaim'], [{ src: 'probe', fixPower: 10 }, { src: 'gear', fixPower: 4 }]);
  assert.deepEqual(t.map((k) => k.label), ['PROBE +10 FIX', 'RECLAIM +2 ★']);
  assert.deepEqual(firedTags(undefined, undefined), []);
  assert.deepEqual(firedTags([], [{ src: 'hero', fixPower: 4 }]), []);
});

test('probeNews and the unreachable error explain the keyword in plain words', () => {
  assert.equal(probeNews('Kestrel', 'Portal', 10), 'Kestrel placed a probe on Portal: fixes there get +10 FIX until it goes blind');
  assert.match(errText('unreachable'), /Hop/);
});

test('isHop is true only for a Hop card', () => {
  assert.equal(isHop(card('add-a-static-route')), true);
  assert.equal(isHop(card('synthetic-monitor')), false);
  assert.equal(isHop(undefined), false);
});

test('oddsSetup: a probe adds FIX, a Bypass drops the strongest snag, a plain fix neither', () => {
  const defs = [{ snagPower: [10, 20] as [number, number], domain: 'any' as const }, { snagPower: [30, 40] as [number, number], domain: 'any' as const }];
  const plain = oddsSetup(card('synthetic-monitor') as FixDef, { snags: defs }, 10);
  assert.deepEqual(plain.mods, []);
  assert.equal(plain.snags.length, 2);
  const foot = oddsSetup(card('synthetic-monitor') as FixDef, { probe: true, snags: defs }, 10);
  assert.deepEqual(foot.mods, [{ src: 'probe', fixPower: 10 }]);
  const zd = oddsSetup(card('anycast-failover') as FixDef, { snags: defs }, 10);
  assert.deepEqual(zd.snags.map((d) => d.snagPower), [[10, 20]]);
});

test('snag keywords get badges and plain tooltips; the action cards have none of their own', () => {
  assert.deepEqual(keywordChips(card('hard-coded-address')).map((k) => k.label), ['Lock-in']);
  assert.deepEqual(keywordChips(card('approval-queue')).map((k) => k.label), ['Freeze']);
  assert.deepEqual(keywordChips(card('forgotten-dns-record')).map((k) => k.label), ['Red Herring']);
  for (const kw of [{ k: 'lockIn' }, { k: 'freeze' }, { k: 'redHerring' }, { k: 'lasting' }] as const) {
    const t = keywordText(kw);
    assert.ok(t.name.length > 2 && t.text.length > 20 && t.text.length < 200, kw.k);
  }
  assert.match(keywordText({ k: 'freeze' }).text, /no refund/);
  assert.match(keywordText({ k: 'redHerring' }).text, /15 FIX/);
});

test('a result shows a rollback and a decoy to the players; the GM, who gets neither field, sees neither tag', () => {
  assert.deepEqual(firedTags([], [], true).map((k) => k.k), ['rollback']);
  assert.deepEqual(firedTags([], [{ src: 'redHerring', fixPower: -15 }], false).map((k) => k.label), ['RED HERRING -15 FIX']);
  assert.deepEqual(firedTags(undefined, undefined, undefined), []);
});

test('GM tool news: the blindSpot result reaches only whoever has it', () => {
  const names = { asset: 'Web Portal', card: 'Synthetic Monitor' };
  assert.match(gmToolNews('blindSpotUsed', { found: true }, names)!, /found and removed/);
  assert.match(gmToolNews('blindSpotUsed', { found: false }, names)!, /no probe there/);
  assert.doesNotMatch(gmToolNews('blindSpotUsed', {}, names)!, /found/); // players
  assert.match(gmToolNews('fixFrozen', {}, names)!, /no stars back/);
  assert.match(gmToolNews('fixRolledBack', {}, names)!, /Synthetic Monitor/);
  assert.match(gmToolNews('redHerringRevealed', {}, names)!, /15 FIX/);
  assert.equal(gmToolNews('turnEnded', {}, names), null);
});

test('the not-allowed toast mentions the new tools', () => {
  assert.match(errText('not_allowed'), /Rollback/);
});
