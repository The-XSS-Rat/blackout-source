import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { loadContent } from '../../src/content/load.ts';
import { loadTutorial, validateTutorial } from '../../src/content/tutorial.ts';
import { applyAction } from '../../src/rules/actions.ts';
import { seededDice } from '../../src/rules/dice.ts';
import { createGame } from '../../src/rules/state.ts';
import type { GameConfig } from '../../src/rules/state.ts';

const content = loadContent('content');
const tutorial = loadTutorial('content', content);
const raw = () => structuredClone(parse(readFileSync('content/tutorial.yaml', 'utf8'))) as { lessons: Array<Record<string, any>> };

test('five lessons, numbered in order', () => {
  assert.deepEqual(tutorial.lessons.map((l) => l.id), [1, 2, 3, 4, 5]);
});

test('tutorial decks only use existing cards of the right side', () => {
  for (const l of tutorial.lessons) {
    for (const id of l.deck) assert.equal(content.cards.get(id)?.side, 'player', `lesson ${l.id}: ${id}`);
    for (const id of l.gmDeck) assert.equal(content.cards.get(id)?.side, 'gm', `lesson ${l.id}: ${id}`);
  }
});

test('the validator rejects unknown cards, wrong sides, recipe results, bad boards and bad numbering', () => {
  const bad = (edit: (r: ReturnType<typeof raw>) => void): string[] => {
    const r = raw();
    edit(r);
    const v = validateTutorial(r, content);
    assert.equal(v.ok, false);
    return v.ok ? [] : v.errors;
  };
  assert.ok(bad((r) => { r.lessons[0]!.deck[0] = 'no-such-card'; }).some((e) => e.includes("unknown card 'no-such-card'")));
  assert.ok(bad((r) => { r.lessons[0]!.deck[0] = 'stale-cache'; }).some((e) => e.includes('is a gm card')));
  assert.ok(bad((r) => { r.lessons[0]!.gmDeck[0] = 'topology-discovery'; }).some((e) => e.includes('is a player card')));
  assert.ok(bad((r) => { r.lessons[0]!.deck[0] = content.recipes.find((x) => x.side === 'player')!.result; }).some((e) => e.includes('recipe result')));
  assert.ok(bad((r) => { r.lessons[1]!.id = 7; }).some((e) => e.includes('id must be 2')));
  assert.ok(bad((r) => { r.lessons[0]!.board.links.push(['portal', 'nowhere']); }).some((e) => e.includes('unknown asset')));
  assert.ok(bad((r) => { r.lessons[0]!.hero = 'the-tangled-core'; }).some((e) => e.includes('hero must be a player hero')));
});

test('a lesson game starts with one seat, the fixed board, the unshuffled deck and the Gem where the lesson says', () => {
  for (const l of tutorial.lessons) {
    const config: GameConfig = { type: 'member', maxSeats: 2, difficulty: l.difficulty, roundCap: l.roundCap, gmHero: 'the-tangled-core', gmDeck: [...l.gmDeck], gemZone: l.gemZone, tutorial: { board: l.board } };
    const s0 = createGame(config, content);
    const dice = seededDice(7);
    const j = applyAction(s0, { kind: 'system' }, { t: 'join', hero: l.hero, deck: [...l.deck] }, content, dice);
    assert.ok(j.ok, `lesson ${l.id} join`);
    if (!j.ok) return;
    const st = applyAction(j.state, { kind: 'gm' }, { t: 'start' }, content, dice);
    assert.ok(st.ok, `lesson ${l.id} start`);
    if (!st.ok) return;
    const seat = st.state.seats[0]!;
    assert.deepEqual(seat.hand.map((c) => c.defId), l.deck.slice(0, 3), `lesson ${l.id}: the opening hand is the top of the deck`);
    assert.deepEqual(st.state.assets.map((a) => a.id), l.board.assets.map((a) => a.id));
    assert.equal(st.state.assets.find((a) => a.gem)!.zone, l.gemZone);
    // asset HP follows the written baseHp (beginner scaling), not the shrunk HP of a lone player
    for (const a of st.state.assets) assert.ok(a.maxHp >= Math.round(l.board.assets.find((x) => x.id === a.id)!.baseHp * 0.9), `lesson ${l.id} ${a.id} hp ${a.maxHp}`);
  }
});

test('outside the guide the normal rules hold: a short GM deck or player deck is illegal and one seat cannot start', () => {
  const l = tutorial.lessons[0]!;
  const config: GameConfig = { type: 'open', maxSeats: 2, difficulty: 'beginner', roundCap: 6, gmHero: 'the-tangled-core', gmDeck: [...l.gmDeck] };
  assert.throws(() => createGame(config, content), /illegal_gm_deck/);
  const normal = createGame({ ...config, gmDeck: [...content.starters.gm['the-tangled-core']!] }, content);
  const j = applyAction(normal, { kind: 'system' }, { t: 'join', hero: 'service-engineer', deck: [...l.deck] }, content, seededDice(1));
  assert.equal(j.ok ? 'ok' : j.error, 'illegal_deck');
  const ok = applyAction(normal, { kind: 'system' }, { t: 'join', hero: 'service-engineer', deck: [...content.starters.player['service-engineer']!] }, content, seededDice(1));
  assert.ok(ok.ok);
  if (ok.ok) assert.equal(applyAction(ok.state, { kind: 'gm' }, { t: 'start' }, content, seededDice(1)).ok, false);
});

test('the bot GM keeps a real budget in a lesson (a lone player does not shrink it to the 5-star floor)', () => {
  const l = tutorial.lessons[2]!;
  const config: GameConfig = { type: 'member', maxSeats: 2, difficulty: l.difficulty, roundCap: l.roundCap, gmHero: 'the-tangled-core', gmDeck: [...l.gmDeck], gemZone: l.gemZone, tutorial: { board: l.board } };
  const dice = seededDice(5);
  const j = applyAction(createGame(config, content), { kind: 'system' }, { t: 'join', hero: l.hero, deck: [...l.deck] }, content, dice);
  assert.ok(j.ok);
  if (!j.ok) return;
  const st = applyAction(j.state, { kind: 'gm' }, { t: 'start' }, content, dice);
  assert.ok(st.ok);
  if (!st.ok) return;
  const b = applyAction(st.state, { kind: 'player', seat: 0 }, { t: 'beginTurn', quizCorrect: false }, content, dice);
  assert.ok(b.ok);
  if (!b.ok) return;
  const e = applyAction(b.state, { kind: 'player', seat: 0 }, { t: 'endTurn' }, content, dice);
  assert.ok(e.ok);
  if (e.ok) { assert.equal(e.state.phase, 'gm_turn'); assert.ok(e.state.gm.stars >= 15, `GM stars ${e.state.gm.stars}`); }
});
