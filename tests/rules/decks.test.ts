import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { bestDeck } from '../../sim/simulate.ts';
import { colourOf } from '../../src/rules/types.ts';
import { deckForGame, draw, MAX_RARES, MAX_ULTRAS, validateDeck } from '../../src/rules/decks.ts';
import type { CardDef, Tier } from '../../src/rules/types.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const onHero = (x: CardDef): boolean => {
  const col = colourOf(x);
  return col === null || content.heroes.get(testHero('player'))!.colours.includes(col);
};
const heroIdsOf = (side: 'player' | 'gm'): string[] => [...content.heroes.values()].filter((h) => h.side === side).map((h) => h.id);
const onGmHero = (x: CardDef): boolean => {
  const col = colourOf(x);
  return col === null || content.heroes.get(testHero('gm'))!.colours.includes(col);
};
const results = new Set(content.recipes.map((r) => r.result));

// Every non-result card of a side, three copies each.
function pool(side: 'player' | 'gm'): string[] {
  return [...content.cards.values()]
    .filter((c) => c.side === side && !results.has(c.id) && (side === 'gm' ? onGmHero(c) : onHero(c)))
    .flatMap((c) => [c.id, c.id, c.id]);
}
const inst = (iid: string, defId: string) => ({ iid, defId });

test('every starter is legal at every difficulty', () => {
  for (const side of ['player', 'gm'] as const) {
    for (const hero of Object.keys(content.starters[side])) {
      const deck = testDeck(side, hero);
      assert.equal(deck.length, 40);
      assert.deepEqual(validateDeck(hero, deck, side, content), [], hero);
      for (const d of ['beginner', 'intermediate', 'advanced'] as Tier[]) {
        const r = deckForGame(deck, d, content);
        assert.ok(r.ok, `${hero} starter on ${d}`);
        if (r.ok) assert.ok(r.cards.length >= 30);
      }
    }
  }
});

test('starters hold normal cards (a player deck also one Bypass ultra), and every hero has one', () => {
  for (const side of ['player', 'gm'] as const) {
    for (const hero of Object.keys(content.starters[side])) {
      const rarities = testDeck(side, hero).map((id) => content.cards.get(id)!.rarity);
      assert.ok(rarities.every((r) => r === 'normal' || (side === 'player' && r === 'ultra')), hero);
      assert.ok(rarities.filter((r) => r === 'ultra').length <= (side === 'player' ? 1 : 0), hero);
    }
  }
  for (const side of ['player', 'gm'] as const) {
    assert.deepEqual(Object.keys(content.starters[side]).sort(), heroIdsOf(side).sort());
  }
});

test('29 and 41 cards -> deck_size', () => {
  const p = pool('player');
  assert.deepEqual(validateDeck(testHero('player'), p.slice(0, 29), 'player', content), ['deck_size']);
  assert.deepEqual(validateDeck(testHero('player'), p.slice(0, 41), 'player', content), ['deck_size']);
  assert.deepEqual(validateDeck(testHero('player'), p.slice(0, 30), 'player', content), []);
  assert.deepEqual(validateDeck(testHero('player'), p.slice(0, 40), 'player', content), []);
});

test('4 copies -> too_many_copies', () => {
  const rest = pool('player').filter((id) => id !== 'synthetic-monitor').slice(0, 26);
  assert.deepEqual(validateDeck(testHero('player'), ['synthetic-monitor', 'synthetic-monitor', 'synthetic-monitor', 'synthetic-monitor', ...rest], 'player', content), ['too_many_copies']);
});

test('combo id -> recipe_result', () => {
  const deck = [...pool('player').slice(0, 29), 'end-to-end-service-restore'];
  assert.deepEqual(validateDeck(testHero('player'), deck, 'player', content), ['recipe_result']);
  const gm = [...pool('gm').slice(0, 29), 'switching-loop-meltdown'];
  assert.deepEqual(validateDeck(testHero('gm'), gm, 'gm', content), ['recipe_result']);
});

test('GM card in player deck -> wrong_side', () => {
  const deck = [...pool('player').slice(0, 29), 'broadcast-storm'];
  assert.deepEqual(validateDeck(testHero('player'), deck, 'player', content), ['wrong_side']);
  assert.ok(validateDeck(testHero('gm'), testDeck('player'), 'gm', content).includes('wrong_side'));
});

test('unknown card -> unknown_card', () => {
  const deck = [...pool('player').slice(0, 29), 'no-such-card'];
  assert.deepEqual(validateDeck(testHero('player'), deck, 'player', content), ['unknown_card']);
});

test('beginner game drops intermediate and advanced cards', () => {
  const deck = testDeck('player');
  const r = deckForGame(deck, 'beginner', content);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.ok(r.cards.length < deck.length);
  assert.ok(r.cards.every((id) => content.cards.get(id)!.tier === 'beginner'));
  const mid = deckForGame(deck, 'intermediate', content);
  assert.ok(mid.ok);
  if (mid.ok) assert.ok(mid.cards.every((id) => content.cards.get(id)!.tier !== 'advanced'));
});

test('deck with 31 advanced cards in a beginner game -> deck_too_small', () => {
  const deck = Array.from({ length: 31 }, () => 'bgp-traffic-engineering');
  assert.deepEqual(deckForGame(deck, 'beginner', content), { ok: false, error: 'deck_too_small' });
  assert.equal(deckForGame(deck, 'advanced', content).ok, true);
});

test('draw reshuffles the discard, dropping recipe results (GM deck too)', () => {
  const deck = [inst('g1', 'broadcast-storm')];
  const discard = [inst('g2', 'switching-loop-meltdown'), inst('g3', 'broadcast-storm'), inst('g4', 'exhausted-address-pool')];
  const out = draw(deck, discard, 5, seededDice(3), content);
  assert.deepEqual(out.map((c) => c.iid).sort(), ['g1', 'g3', 'g4']);
  assert.equal(deck.length, 0);
  assert.equal(discard.length, 0);
});

test('limits are 10 rares and 1 ultra', () => {
  assert.equal(MAX_RARES, 10);
  assert.equal(MAX_ULTRAS, 1);
});

test('11 rares -> too_many_rares; 10 rares + 1 ultra is legal', () => {
  // Content has only a few rare cards per side, so make synthetic rares from normals.
  const c = testContent();
  const normals = [...c.cards.values()].filter((x) => x.side === 'player' && !results.has(x.id) && x.rarity === 'normal' && onHero(x));
  const rareIds: string[] = [];
  normals.slice(0, 4).forEach((x, i) => {
    c.cards.set(`rare-${i}`, { ...x, id: `rare-${i}`, rarity: 'rare' });
    rareIds.push(`rare-${i}`, `rare-${i}`, `rare-${i}`);
  });
  c.cards.set('ultra-0', { ...normals[0]!, id: 'ultra-0', rarity: 'ultra' });
  c.cards.set('ultra-1', { ...normals[0]!, id: 'ultra-1', rarity: 'ultra' });
  const filler = normals.flatMap((x) => [x.id, x.id, x.id]).slice(0, 20);
  assert.deepEqual(validateDeck(testHero('player'), [...rareIds.slice(0, 11), ...filler], 'player', c), ['too_many_rares']);
  assert.deepEqual(validateDeck(testHero('player'), [...rareIds.slice(0, 10), 'ultra-0', ...filler], 'player', c), []);
});

test('2 ultras -> too_many_ultras', () => {
  const c = testContent();
  const normals = [...c.cards.values()].filter((x) => x.side === 'player' && !results.has(x.id) && x.rarity === 'normal' && onHero(x));
  c.cards.set('ultra-0', { ...normals[0]!, id: 'ultra-0', rarity: 'ultra' });
  c.cards.set('ultra-1', { ...normals[0]!, id: 'ultra-1', rarity: 'ultra' });
  const filler = normals.flatMap((x) => [x.id, x.id, x.id]).slice(0, 30);
  assert.deepEqual(validateDeck(testHero('player'), ['ultra-0', 'ultra-1', ...filler], 'player', c), ['too_many_ultras']);
});

test('bestDeck is legal at every difficulty and uses the rarity room', () => {
  for (const side of ['player', 'gm'] as const) {
    for (const d of ['beginner', 'intermediate', 'advanced'] as Tier[]) {
      for (const hero of heroIdsOf(side)) {
        const deck = bestDeck(side, d, content, hero);
        assert.deepEqual(validateDeck(hero, deck, side, content), [], `${hero} at ${d}`);
      }
      const deck = bestDeck(side, d, content);
      const ultras = deck.filter((id) => content.cards.get(id)!.rarity === 'ultra').length;
      assert.ok(ultras <= 1);
    }
  }
  const adv = bestDeck('gm', 'advanced', content, testHero('gm', 1));
  assert.equal(adv.filter((id) => content.cards.get(id)!.rarity === 'ultra').length, 1);
});

test('colourOf: domain for fix and snag, null for any and colourless kinds', () => {
  assert.equal(colourOf(content.cards.get('synthetic-monitor')!), 'web');
  assert.equal(colourOf(content.cards.get('broadcast-storm')!), 'routing');
  assert.equal(colourOf(content.cards.get('ping-test')!), null);
  assert.equal(colourOf(content.cards.get('packet-loss')!), null);
  const anyDef = { ...content.cards.get('broadcast-storm')!, domain: 'any' } as never;
  assert.equal(colourOf(anyDef), null);
});
