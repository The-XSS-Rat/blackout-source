// Collections, decks, packs, gifts and points (design §19, arch §7).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';
import { awardForEvents, ensureGrants, packPool, rollPack, ULTRA_ODDS } from '../../src/server/collections.ts';
import { tick } from '../../src/server/scheduler.ts';
import { tx } from '../../src/server/db.ts';
import { colourOf } from '../../src/rules/types.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
const content = deps.content;

const get = async (t: T, u: User, path: string) => {
  const r = await fetch(`${t.base}${path}`, { headers: { cookie: u.cookie } });
  return { status: r.status, body: await r.json() as Record<string, any> };
};
const answerFor = (q: { questionId: string; options: string[] }, correct: boolean) => {
  const bank = deps.quiz.byId.get(q.questionId)!;
  const right = q.options.indexOf(bank.options[bank.answer]!);
  return correct ? right : (right + 1) % 4;
};
const one = async (t: T, sql: string, args: unknown[] = []) => (await t.db.pool.query(sql, args)).rows[0] as Record<string, any>;
const balance = async (t: T, u: User, pool = 'player') => (await t.db.pool.query('SELECT balance FROM points_balances WHERE uid = $1 AND pool = $2', [u.uid, pool])).rows[0]?.balance ?? 0;
const grantPoints = (t: T, admin: User, callsign: string, amount: number, side = 'player') =>
  t.call(admin, '/api/admin/gifts', { kind: 'points', side, amount, callsign, note: 'test grant' });
/** The player's own first-hero pick (design §21.4): slot 1, the starter deck comes with it. */
const pickFirst = async (t: T, u: User, hero = Object.keys(content.starters.player)[0]!) => {
  const r = await t.call(u, '/api/heroes/pick', { side: 'player', hero });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return hero;
};
const starterOf = (hero: string) => content.starters.player[hero]!;

// ---------------------------------------------------------------- starters, admin, welcome

test('starter grant: first hero, 40 owned cards and a starter deck, once; GM starter only for GM roles', { skip }, async () => {
  const t = await setup();
  try {
    const free = await t.user('FreeFran', ['free']);
    // nothing is granted for the player side until the member picks: no hero, no cards, no deck
    const none = await get(t, free, '/api/collection');
    assert.deepEqual([none.body.heroes, none.body.cards, none.body.heroSlots.player], [[], [], { owned: 0, allowed: 1 }]);
    assert.equal((await get(t, free, '/api/decks')).body.decks.length, 0);
    assert.equal((await t.call(free, '/api/heroes/pick', { side: 'player', hero: 'nobody' })).body.error, 'bad_hero');
    await pickFirst(t, free);
    assert.equal((await t.call(free, '/api/heroes/pick', { side: 'player', hero: Object.keys(content.starters.player)[1] })).body.error, 'no_free_slot');
    const a = await get(t, free, '/api/collection');
    assert.equal(a.status, 200);
    assert.equal(a.body.all, false);
    assert.equal(a.body.heroes.length, 1);
    assert.equal(a.body.heroes[0].side, 'player');
    const hero = a.body.heroes[0].id as string;
    assert.equal(a.body.cards.reduce((n: number, c: any) => n + c.copies, 0), starterOf(hero).length);
    const d = await get(t, free, '/api/decks');
    assert.equal(d.body.decks.length, 1);
    assert.deepEqual([d.body.decks[0].isStarter, d.body.decks[0].valid, d.body.decks[0].cards.length], [true, true, 40]);
    // again, and in parallel: nothing is granted twice
    await Promise.all([ensureGrants(t.db.pool, deps, free.uid, ['free']), ensureGrants(t.db.pool, deps, free.uid, ['free']), get(t, free, '/api/collection')]);
    const b = await get(t, free, '/api/collection');
    assert.deepEqual(b.body.cards, a.body.cards);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM decks WHERE uid = $1', [free.uid])).n, 1);
    // a coach gets the GM starter at sign-in; the player hero is its own pick
    const coach = await t.user('CoachCal', ['coach']);
    const c = await get(t, coach, '/api/collection');
    assert.deepEqual(c.body.heroes.map((h: any) => h.side), ['gm']);
    await pickFirst(t, coach);
    assert.equal((await get(t, coach, '/api/decks')).body.decks.length, 2);
    assert.equal(a.body.heroSlots.player.allowed, 1);
  } finally { await t.close(); }
});

test('admin owns every card and hero by role: no rows are stored, and any legal deck can be saved', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('Boss1', ['admin']);
    const r = await get(t, admin, '/api/collection');
    assert.deepEqual([r.body.all, r.body.cards.length], [true, 0]);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM collection_cards')).n, 0);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM heroes_owned')).n, 0);
    const hero = Object.keys(content.starters.player)[2]!;
    const save = await t.call(admin, '/api/decks', { side: 'player', hero, name: 'All mine', cards: starterOf(hero) });
    assert.equal(save.status, 200, JSON.stringify(save.body));
    assert.equal(save.body.valid, true);
    // a normal account cannot use that hero or those cards
    const free = await t.user('FreeFran', ['free']);
    await pickFirst(t, free);
    const mine = (await get(t, free, '/api/collection')).body.heroes[0].id as string;
    const other = Object.keys(content.starters.player).find((h) => h !== mine && starterOf(h).some((c) => !starterOf(mine).includes(c)))!;
    const no = await t.call(free, '/api/decks', { side: 'player', hero: other, name: 'Nope', cards: starterOf(other) });
    assert.deepEqual([no.status, no.body.error], [422, 'not_owned']);
    assert.equal((await t.call(free, '/api/heroes/pick', { side: 'player', hero: other })).body.error, 'no_free_slot');
    assert.equal((await t.call(admin, '/api/heroes/pick', { side: 'player', hero: other })).body.error, 'owns_all');
  } finally { await t.close(); }
});

test('welcome gift: members once only (races, role removed and re-granted), others never; five rare-or-better cards when opened', { skip }, async () => {
  const t = await setup();
  try {
    const m = await t.user('Member1', ['member']);
    await Promise.all([1, 2, 3, 4, 5].map(() => ensureGrants(t.db.pool, deps, m.uid, ['member'])));
    const kinds = async (u: User) => (await t.db.pool.query('SELECT kind FROM packs WHERE uid = $1 ORDER BY kind', [u.uid])).rows.map((r) => r.kind);
    assert.deepEqual(await kinds(m), ['single', 'single', 'single', 'welcome5']);
    await ensureGrants(t.db.pool, deps, m.uid, ['free']);
    await ensureGrants(t.db.pool, deps, m.uid, ['member']); // removed and granted again
    await t.db.pool.query('UPDATE accounts SET roles = $2 WHERE uid = $1', [m.uid, ['member']]);
    assert.deepEqual(await kinds(m), ['single', 'single', 'single', 'welcome5']);
    assert.equal((await one(t, `SELECT count(*)::int n FROM pack_grants WHERE uid = $1 AND source = 'welcome'`, [m.uid])).n, 1);
    assert.equal((await one(t, `SELECT count(*)::int n FROM audit_log WHERE action = 'gift.welcome' AND subject_id = $1 AND actor = 'system'`, [m.uid])).n, 1);
    // the database itself refuses a second welcome grant
    await assert.rejects(t.db.pool.query(`INSERT INTO pack_grants (id, uid, source, side, kind, qty) VALUES ($1, $2, 'welcome', 'player', 'welcome', 1)`, [randomUUID(), m.uid]), /unique/);
    const free = await t.user('FreeFran', ['free']);
    await ensureGrants(t.db.pool, deps, free.uid, ['free']);
    assert.deepEqual(await kinds(free), []);
    // opening the welcome5 pack: 5 cards, all rare or better, player side
    const list = (await get(t, m, '/api/packs')).body.packs as any[];
    const w = list.find((p) => p.kind === 'welcome5');
    const open = await t.call(m, `/api/packs/${w.id}/open`, {});
    assert.equal(open.status, 200);
    assert.equal(open.body.cards.length, 5);
    for (const c of open.body.cards) {
      assert.ok(['rare', 'ultra'].includes(c.rarity));
      assert.equal(content.cards.get(c.id)!.side, 'player');
      assert.equal(content.cards.get(c.id)!.rarity, c.rarity);
    }
  } finally { await t.close(); }
});

// ---------------------------------------------------------------- packs

test('pack odds: 1P is 4 normal + 1 rare slot, ultra 1 in 10; pools hold no heroes or recipe results', { skip }, () => {
  const pr = rollPack(content, 'player', 'single');
  assert.deepEqual(pr.rolls.map((r) => r.slot), ['normal', 'normal', 'normal', 'normal', 'rare']);
  assert.deepEqual(pr.rolls.slice(0, 4).map((r) => r.rarity), ['normal', 'normal', 'normal', 'normal']);
  assert.equal(pr.contents.length, 5);
  // forced draws: 0 on the ultra roll is an ultra; anything else is a rare
  const seq = (vals: number[]) => { let i = 0; return () => vals[i++ % vals.length]!; };
  assert.equal(rollPack(content, 'player', 'single', seq([0, 0, 0, 0, 0, 0])).rolls[4]!.rarity, 'ultra');
  assert.equal(rollPack(content, 'player', 'single', seq([0, 0, 0, 0, 9, 0])).rolls[4]!.rarity, 'rare');
  assert.deepEqual(rollPack(content, 'gm', 'single').rolls.map((r) => content.cards.get(r.card)!.side), ['gm', 'gm', 'gm', 'gm', 'gm']);
  assert.equal(rollPack(content, 'player', 'rare').contents.length, 10);
  const up = rollPack(content, 'player', 'ultra');
  assert.equal(up.contents.length, 50);
  assert.equal(up.rolls.filter((r) => r.slot === 'ultra').length, 1);
  // frequencies with the real crypto source
  let ultras = 0;
  const N = 4000;
  for (let i = 0; i < N; i++) if (rollPack(content, 'player', 'single').rolls[4]!.rarity === 'ultra') ultras++;
  assert.ok(ultras / N > 0.07 && ultras / N < 0.13, `ultra share ${ultras / N} should be near 1/${ULTRA_ODDS}`);
  const results = new Set(content.recipes.map((r) => r.result));
  for (const side of ['player', 'gm'] as const) for (const rar of ['normal', 'rare', 'ultra'] as const) {
    const p = packPool(content, side, rar);
    assert.ok(p.length > 0);
    assert.ok(p.every((id) => !content.heroes.has(id) && !results.has(id) && content.cards.get(id)!.rarity === rar));
  }
});

test('open: only the owner, idempotent (parallel too), result stored in full and added to the collection once', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('Boss1', ['admin']);
    const a = await t.user('PlayerAnn', ['free']);
    const b = await t.user('PlayerBob', ['free']);
    assert.equal((await t.call(admin, '/api/admin/gifts', { kind: 'packs', side: 'player', qty: 2, callsign: 'PlayerAnn', note: 'welcome' })).status, 200);
    const packs = (await get(t, a, '/api/packs')).body.packs as any[];
    assert.equal(packs.length, 2);
    assert.ok(packs.every((p) => p.state === 'unopened' && p.cards === null));
    const id = packs[0].id as string;
    await get(t, a, '/api/collection'); // starters first, so the counts below are exact
    const before = (await get(t, a, '/api/collection')).body.cards as { id: string; copies: number }[];
    assert.equal((await t.call(b, `/api/packs/${id}/open`, {})).status, 404); // not the owner
    assert.equal((await get(t, b, `/api/packs/${id}`)).status, 404);
    assert.equal((await one(t, 'SELECT state FROM packs WHERE id = $1', [id])).state, 'unopened');
    const results = await Promise.all([1, 2, 3, 4].map(() => t.call(a, `/api/packs/${id}/open`, {})));
    assert.ok(results.every((r) => r.status === 200));
    const first = results.find((r) => !r.body.alreadyOpened)!;
    assert.equal(results.filter((r) => !r.body.alreadyOpened).length, 1, 'exactly one roll');
    for (const r of results) assert.deepEqual(r.body.cards, first.body.cards);
    const row = await one(t, 'SELECT state, contents, rolls, content_version, opened_at FROM packs WHERE id = $1', [id]);
    assert.equal(row.state, 'opened');
    assert.deepEqual(row.contents, first.body.cards.map((c: any) => c.id));
    assert.equal(row.rolls.length, 5);
    assert.ok(row.rolls.every((r: any) => r.draws.length >= 1 && r.draws.every((d: any) => Number.isInteger(d.value) && d.value < d.range)));
    assert.equal(row.content_version, deps.contentHash);
    const after = (await get(t, a, '/api/collection')).body.cards as { id: string; copies: number }[];
    const sum = (xs: { copies: number }[]) => xs.reduce((n, c) => n + c.copies, 0);
    assert.equal(sum(after) - sum(before), 5);
    const again = await t.call(a, `/api/packs/${id}/open`, {});
    assert.equal(again.body.alreadyOpened, true);
    assert.equal(sum((await get(t, a, '/api/collection')).body.cards), sum(after));
    assert.deepEqual((await get(t, a, `/api/packs/${id}`)).body.cards, first.body.cards);
    // an opened or revoked pack of someone else's id and a bad id
    assert.equal((await t.call(a, '/api/packs/not-a-uuid/open', {})).status, 404);
    await t.db.pool.query(`UPDATE packs SET state = 'frozen' WHERE id = $1`, [packs[1].id]);
    assert.equal((await t.call(a, `/api/packs/${packs[1].id}/open`, {})).body.error, 'pack_unavailable');
  } finally { await t.close(); }
});

// ---------------------------------------------------------------- decks

test('decks: drafts keep their errors; unknown, foreign and unowned cards are refused; 20 per side; starters are fixed', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('DeckDan', ['free']);
    const other = await t.user('DeckEve', ['free']);
    await pickFirst(t, u); await pickFirst(t, other);
    const hero = (await get(t, u, '/api/collection')).body.heroes[0].id as string;
    const st = starterOf(hero);
    const draft = await t.call(u, '/api/decks', { side: 'player', hero, name: 'Short', cards: st.slice(0, 5) });
    assert.equal(draft.status, 200);
    assert.deepEqual([draft.body.valid, draft.body.errors], [false, ['deck_size']]);
    const four = await t.call(u, '/api/decks', { side: 'player', hero, name: 'Four', cards: [st[0], st[0], st[0], st[0], ...st.slice(1, 30)] });
    assert.equal(four.body.error, 'not_owned'); // owned 3, so a 4th copy is not owned
    const unk = await t.call(u, '/api/decks', { side: 'player', hero, name: 'X', cards: [...st.slice(0, 29), 'no-such-card'] });
    assert.deepEqual([unk.status, unk.body.error, unk.body.details], [422, 'deck_invalid', ['unknown_card']]);
    const gmCard = [...content.cards.values()].find((c) => c.side === 'gm')!.id;
    assert.equal((await t.call(u, '/api/decks', { side: 'player', hero, name: 'X', cards: [...st.slice(0, 29), gmCard] })).body.details[0], 'wrong_side');
    assert.equal((await t.call(u, '/api/decks', { side: 'gm', hero, name: 'X', cards: [] })).status, 403); // GM decks need a GM role
    for (const bad of [{ side: 'player', hero, name: '', cards: st }, { side: 'player', hero, name: 'ok', cards: st, extra: 1 }, { side: 'player', hero, name: 'ok', cards: 'x' }, { side: 'player', hero: 'nobody', name: 'ok', cards: st }]) {
      assert.equal((await t.call(u, '/api/decks', bad)).status, 400);
    }
    // a legal copy of the starter is valid; update it; another account cannot touch it
    const good = await t.call(u, '/api/decks', { side: 'player', hero, name: 'Mine', cards: st });
    assert.deepEqual([good.body.valid, good.body.errors], [true, []]);
    assert.equal((await t.call(u, `/api/decks/${good.body.id}`, { name: 'Renamed', cards: st.slice(0, 35) })).body.name, 'Renamed');
    assert.equal((await t.call(other, `/api/decks/${good.body.id}`, { name: 'Not yours' })).status, 404);
    assert.equal((await t.call(other, `/api/decks/${good.body.id}/delete`, {})).status, 404);
    const starter = (await get(t, u, '/api/decks')).body.decks.find((d: any) => d.isStarter);
    assert.equal((await t.call(u, `/api/decks/${starter.id}`, { name: 'Edit' })).status, 409);
    assert.equal((await t.call(u, `/api/decks/${starter.id}/delete`, {})).status, 409);
    assert.equal((await t.call(u, `/api/decks/${good.body.id}/delete`, {})).status, 200);
    assert.equal((await get(t, u, '/api/decks')).body.decks.length, 2); // starter + draft
    for (let i = 0; i < 18; i++) assert.equal((await t.call(u, '/api/decks', { side: 'player', hero, name: `D${i}`, cards: st })).status, 200);
    assert.equal((await t.call(u, '/api/decks', { side: 'player', hero, name: 'D19', cards: st })).body.error, 'too_many_decks');
  } finally { await t.close(); }
});

test('joining and creating with a deckId: ownership, legality and the difficulty filter; no deckId stays as before', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCal', ['coach']);
    const admin = await t.user('Boss1', ['admin']);
    await pickFirst(t, coach);
    const ann = await t.user('PlayerAnn', ['free']);
    const bob = await t.user('PlayerBob', ['free']);
    const hero = await pickFirst(t, ann);
    await pickFirst(t, bob);
    const annDecks = (await get(t, ann, '/api/decks')).body.decks as any[];
    const annStarter = annDecks[0];
    const draft = (await t.call(ann, '/api/decks', { side: 'player', hero, name: 'Short', cards: starterOf(hero).slice(0, 10) })).body;
    const g = await t.call(coach, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core' });
    const gameId = g.body.gameId as string;
    const code = ((await t.call(coach, `/api/games/${gameId}/invites`, { uses: 9, expiresDays: 7 })).body.url as string).split('/join/')[1]!;
    const join = (u: User, body: object) => t.call(u, `/api/invites/${code}/join`, body);
    // illegal draft: 422 with the engine's list; someone else's deck: 404; bad ids: 400
    const bad = await join(ann, { deckId: draft.id });
    assert.deepEqual([bad.status, bad.body.error, bad.body.details], [422, 'deck_invalid', ['deck_size']]);
    assert.equal((await join(bob, { deckId: annStarter.id })).status, 404);
    assert.equal((await join(ann, { deckId: 'nope' })).status, 400);
    assert.equal((await join(ann, { deckId: annStarter.id, hero: 'someone-else' })).status, 400);
    assert.equal((await t.db.pool.query('SELECT 1 FROM seats WHERE game_id = $1', [gameId])).rowCount, 0);
    // a deck that lost its cards (collection changed) is refused as not owned
    await t.db.pool.query('UPDATE collection_cards SET copies = 1 WHERE uid = $1', [ann.uid]);
    assert.equal((await join(ann, { deckId: annStarter.id })).body.error, 'not_owned');
    await t.db.pool.query('UPDATE collection_cards SET copies = 3 WHERE uid = $1', [ann.uid]);
    const ok = await join(ann, { deckId: annStarter.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const seatState = (await one(t, 'SELECT state FROM game_state WHERE game_id = $1', [gameId])).state;
    assert.equal(seatState.seats[0].hero, hero);
    const atTier = starterOf(hero).filter((id) => content.cards.get(id)!.tier === 'beginner'); // the engine leaves out cards above the difficulty
    assert.deepEqual(seatState.seats[0].deck.map((c: any) => c.defId).sort(), [...atTier].sort());
    // no deckId and no hero: still 400 bad_hero, and the old way (hero only) still joins with the starter
    assert.equal((await join(bob, {})).body.error, 'bad_hero');
    assert.equal((await join(bob, { hero: 'service-engineer' })).status, 200);
    // difficulty filter: an admin deck with one card above beginner leaves 29 cards in a beginner game
    const adv = [...content.cards.values()].find((c) => c.side === 'player' && c.tier !== 'beginner' && c.rarity === 'normal'
      && !content.recipes.some((r) => r.result === c.id) && (colourOf(c) === null || content.heroes.get('service-engineer')!.colours.includes(colourOf(c)!)))!;
    const cards = [...starterOf('service-engineer').slice(0, 29), adv.id];
    const mixed = await t.call(admin, '/api/decks', { side: 'player', hero: 'service-engineer', name: 'Mixed', cards });
    assert.equal(mixed.body.valid, true, JSON.stringify(mixed.body));
    const g2 = await t.call(admin, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core' });
    const code2 = ((await t.call(admin, `/api/games/${g2.body.gameId}/invites`, { uses: 9, expiresDays: 7 })).body.url as string).split('/join/')[1]!;
    const carl = await t.user('PlayerCarl', ['member']);
    const adm2 = await t.user('Boss2', ['admin']);
    const mixed2 = await t.call(adm2, '/api/decks', { side: 'player', hero: 'service-engineer', name: 'Mixed', cards });
    const small = await t.call(adm2, `/api/invites/${code2}/join`, { deckId: mixed2.body.id });
    assert.deepEqual([small.status, small.body.error], [422, 'deck_too_small']);
    void carl;
    // creating a game: play mode with my own deck, host mode with my own GM deck
    const play = await t.call(coach, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core', mode: 'play', bots: 1, deckId: (await get(t, coach, '/api/decks')).body.decks.find((d: any) => d.side === 'player').id });
    assert.equal(play.status, 200, JSON.stringify(play.body));
    const gmDeck = (await get(t, coach, '/api/decks')).body.decks.find((d: any) => d.side === 'gm');
    const host = await t.call(coach, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmDeckId: gmDeck.id });
    assert.equal(host.status, 200, JSON.stringify(host.body));
    assert.equal((await one(t, 'SELECT gm_hero FROM games WHERE id = $1', [host.body.gameId])).gm_hero, gmDeck.hero);
    assert.equal((await t.call(coach, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core', deckId: annStarter.id })).status, 400); // host mode: no seat
    assert.equal((await t.call(coach, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmDeckId: annDecks[0].id })).status, 404); // not mine
  } finally { await t.close(); }
});

// ---------------------------------------------------------------- points

/** One full round of a roundCap-1 game: each player takes their turn, then the GM ends. */
async function playRound(t: T, gm: User, players: User[], gameId: string, o: { correct?: boolean[]; skip?: number[] } = {}) {
  for (let i = 0; i < players.length; i++) {
    const seat = await t.onTurnSeat(gameId);
    const p = players[seat]!;
    if (o.skip?.includes(seat)) {
      await t.db.pool.query(`UPDATE deadlines SET due_at = now() - interval '1 second' WHERE game_id = $1 AND kind = 'turn'`, [gameId]);
      assert.equal(await tick(t.db.pool, deps), 1);
      continue;
    }
    const q = (await t.call(p, `/api/games/${gameId}/quiz`, {})).body as any;
    const a = await t.call(p, `/api/games/${gameId}/quiz/answer`, { questionId: q.questionId, choice: answerFor(q, o.correct?.[seat] ?? false) });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const e = await t.call(p, `/api/games/${gameId}/actions`, { key: randomUUID().slice(0, 16), action: { t: 'endTurn' } });
    assert.equal(e.status, 200, JSON.stringify(e.body));
  }
  const e = await t.call(gm, `/api/games/${gameId}/actions`, { key: randomUUID().slice(0, 16), action: { t: 'gmEndTurn' } });
  assert.equal(e.status, 200, JSON.stringify(e.body));
}
const ledger = async (t: T, u: User, gameId: string) =>
  (await t.db.pool.query('SELECT pool, reason, delta, ref FROM points_ledger WHERE uid = $1 AND game_id = $2 ORDER BY id', [u.uid, gameId])).rows as { pool: string; reason: string; delta: number; ref: string }[];

async function oneRoundGame(t: T) {
  const gm = await t.user('CoachCarl', ['coach']);
  const g = await t.call(gm, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 1, turnHours: 24, gmHero: 'the-tangled-core' });
  const gameId = g.body.gameId as string;
  const code = ((await t.call(gm, `/api/games/${gameId}/invites`, { uses: 5, expiresDays: 7 })).body.url as string).split('/join/')[1]!;
  const players: User[] = [];
  for (const n of ['PlayerAnn', 'PlayerBob']) {
    const p = await t.user(n, ['free']);
    assert.equal((await t.call(p, `/api/invites/${code}/join`, { hero: 'service-engineer' })).status, 200);
    players.push(p);
  }
  assert.equal((await t.call(gm, `/api/games/${gameId}/start`, {})).status, 200);
  return { gm, players, gameId };
}

test('points: +10 per played turn, +5 right quiz, +20 finish, +30 win; a timed-out turn pays nothing; GM earns its own pool', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await oneRoundGame(t);
    // seat 0 plays with a right answer; seat 1 is timed out (skipped)
    const first = await t.onTurnSeat(gameId);
    await playRound(t, gm, players, gameId, { correct: [true, true], skip: [1 - first] });
    const state = (await one(t, 'SELECT state FROM game_state WHERE game_id = $1', [gameId])).state;
    assert.equal(state.phase, 'ended');
    assert.equal(state.winner, 'gm');
    const played = players[first]!, skipped = players[1 - first]!;
    assert.deepEqual((await ledger(t, played, gameId)).map((r) => [r.reason, r.delta]), [['turn', 10], ['quiz', 5], ['finish', 20]]);
    assert.deepEqual(await ledger(t, skipped, gameId), []); // skipped: no turn, no finish, and the GM won
    assert.equal(await balance(t, played), 35);
    assert.equal(await balance(t, skipped), 0);
    assert.deepEqual((await ledger(t, gm, gameId)).map((r) => [r.pool, r.reason, r.delta]), [['gm', 'turn', 10], ['gm', 'finish', 20], ['gm', 'win', 30]]);
    assert.equal(await balance(t, gm, 'gm'), 60);
    assert.equal(await balance(t, gm, 'player'), 0);
    const api = (await get(t, played, '/api/points')).body;
    assert.deepEqual([api.player, api.gm, api.packPrice], [35, 0, 1000]);
    // replaying the same events (a retried transaction) changes nothing
    const events = (await t.db.pool.query('SELECT event FROM game_events WHERE game_id = $1 ORDER BY pos', [gameId])).rows.map((r) => r.event);
    for (let i = 0; i < 2; i++) await tx(t.db.pool, (c) => awardForEvents(c, gameId, state, events));
    assert.equal(await balance(t, played), 35);
    assert.equal(await balance(t, gm, 'gm'), 60);
    assert.equal((await one(t, 'SELECT count(*)::int n FROM points_ledger WHERE game_id = $1', [gameId])).n, 3 + 3);
    // the ledger sums to the balance
    assert.equal((await one(t, `SELECT sum(delta)::int s FROM points_ledger WHERE uid = $1 AND pool = 'player'`, [played.uid])).s, 35);
  } finally { await t.close(); }
});

test('points: a wrong quiz answer pays the turn only; a winning side gets +30 on top', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await oneRoundGame(t);
    await playRound(t, gm, players, gameId, { correct: [false, false] });
    for (const p of players) assert.deepEqual((await ledger(t, p, gameId)).map((r) => r.reason), ['turn', 'finish']);
    // a players' win: drive the awarding directly with a winner (the engine path is the same events)
    const ev = [{ seq: 99, type: 'gameEnded', all: { winner: 'players' } }] as any;
    const state = (await one(t, 'SELECT state FROM game_state WHERE game_id = $1', [gameId])).state;
    await tx(t.db.pool, (c) => awardForEvents(c, gameId, state, ev));
    for (const p of players) assert.deepEqual((await ledger(t, p, gameId)).map((r) => r.reason), ['turn', 'finish', 'win']);
    assert.equal(await balance(t, players[0]!), 10 + 20 + 30);
  } finally { await t.close(); }
});

test('points: bots earn nothing, not even as the GM; the human who plays against them does', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCal', ['coach']);
    const g = await t.call(coach, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 1, turnHours: 24, mode: 'play', hero: 'service-engineer', gmHero: 'the-tangled-core', bots: 1, start: true });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const gameId = g.body.gameId as string;
    const ended = async () => (await one(t, 'SELECT state FROM game_state WHERE game_id = $1', [gameId])).state.phase === 'ended';
    for (let i = 0; i < 40 && !await ended(); i++) {
      const st = (await one(t, 'SELECT state FROM game_state WHERE game_id = $1', [gameId])).state;
      if (st.phase === 'player_turn' && st.turnOrder[st.turnIndex] === 0) {
        const q = (await t.call(coach, `/api/games/${gameId}/quiz`, {})).body as any;
        await t.call(coach, `/api/games/${gameId}/quiz/answer`, { questionId: q.questionId, choice: answerFor(q, true) });
        assert.equal((await t.call(coach, `/api/games/${gameId}/actions`, { key: randomUUID().slice(0, 16), action: { t: 'endTurn' } })).status, 200);
      } else {
        await t.db.pool.query(`UPDATE deadlines SET due_at = now() - interval '1 second', claimed_until = NULL WHERE game_id = $1 AND kind = 'bot'`, [gameId]);
        await tick(t.db.pool, deps);
      }
    }
    assert.ok(await ended(), 'the game ran to its end');
    assert.equal((await one(t, `SELECT count(*)::int n FROM points_ledger WHERE uid LIKE 'bot-%'`)).n, 0);
    assert.equal((await one(t, `SELECT count(*)::int n FROM points_balances WHERE uid LIKE 'bot-%'`)).n, 0);
    assert.deepEqual((await ledger(t, coach, gameId)).map((r) => r.reason), ['turn', 'quiz', 'finish']);
  } finally { await t.close(); }
});

// ---------------------------------------------------------------- spending

test('buy a single pack for 1000 points: 999 fails, exactly 1000 works, GM points buy GM packs, a balance is never negative', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('Boss1', ['admin']);
    const u = await t.user('PlayerAnn', ['free']);
    const buy = (x: User, side = 'player') => t.call(x, '/api/packs/buy-with-points', { side });
    assert.equal((await buy(u)).body.error, 'not_enough_points'); // no balance row at all
    assert.equal((await grantPoints(t, admin, 'PlayerAnn', 999)).status, 200);
    assert.deepEqual([(await buy(u)).status, await balance(t, u)], [422, 999]);
    assert.equal((await grantPoints(t, admin, 'PlayerAnn', 1)).status, 200);
    const ok = await buy(u);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.balance, 0);
    assert.equal(await balance(t, u), 0);
    const pack = await one(t, 'SELECT p.kind, p.side, p.state, g.source FROM packs p JOIN pack_grants g ON g.id = p.grant_id WHERE p.id = $1', [ok.body.packId]);
    assert.deepEqual(pack, { kind: 'single', side: 'player', state: 'unopened', source: 'points' });
    assert.equal((await buy(u)).status, 422);
    // the GM pool is separate: player points do not buy GM packs, and a free account cannot buy GM packs at all
    assert.equal((await buy(u, 'gm')).status, 403);
    const coach = await t.user('CoachCal', ['coach']);
    await grantPoints(t, admin, 'CoachCal', 5000);
    assert.equal((await buy(coach, 'gm')).status, 422);
    await grantPoints(t, admin, 'CoachCal', 1000, 'gm');
    assert.equal((await buy(coach, 'gm')).status, 200);
    assert.equal((await one(t, `SELECT side FROM packs WHERE uid = $1`, [coach.uid])).side, 'gm');
    assert.equal(await balance(t, coach, 'player'), 5000);
    // concurrent buys: 1500 points allow one, 3000 allow three, never below zero
    const v = await t.user('PlayerVic', ['free']);
    await grantPoints(t, admin, 'PlayerVic', 1500);
    const r1 = await Promise.all([1, 2, 3, 4, 5].map(() => buy(v)));
    assert.equal(r1.filter((r) => r.status === 200).length, 1);
    assert.ok(r1.filter((r) => r.status !== 200).every((r) => r.body.error === 'not_enough_points'));
    assert.equal(await balance(t, v), 500);
    const w = await t.user('PlayerWil', ['free']);
    await grantPoints(t, admin, 'PlayerWil', 3000);
    const r2 = await Promise.all([1, 2, 3, 4, 5, 6].map(() => buy(w)));
    assert.equal(r2.filter((r) => r.status === 200).length, 3);
    assert.equal(await balance(t, w), 0);
    assert.equal((await one(t, `SELECT count(*)::int n FROM packs WHERE uid = $1`, [w.uid])).n, 3);
    // the database refuses a negative balance outright
    await assert.rejects(t.db.pool.query(`UPDATE points_balances SET balance = -1 WHERE uid = $1`, [w.uid]), /check/);
    assert.equal((await t.call(u, '/api/packs/buy-with-points', { side: 'player', qty: 5 })).status, 400);
  } finally { await t.close(); }
});

// ---------------------------------------------------------------- admin gifts and audit

test('admin gifts: admin only, validated, audited; to a callsign or to every human seat of a game; points grants too', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('Boss1', ['admin']);
    const ann = await t.user('PlayerAnn', ['free']);
    const coach = await t.user('CoachCal', ['coach']);
    const gift = (u: User, body: object) => t.call(u, '/api/admin/gifts', body);
    const base = { kind: 'packs', side: 'player', qty: 3, callsign: 'PlayerAnn', note: 'thanks for testing' };
    for (const u of [ann, coach]) assert.equal((await gift(u, base)).status, 403);
    assert.equal((await t.db.pool.query('SELECT 1 FROM packs')).rowCount, 0);
    // CSRF and Origin are checked like every other write
    const noCsrf = await fetch(`${t.base}/api/admin/gifts`, { method: 'POST', body: JSON.stringify(base), headers: { cookie: admin.cookie, 'content-type': 'application/json', origin: t.origin } });
    assert.equal(noCsrf.status, 403);
    for (const bad of [{ ...base, qty: 0 }, { ...base, qty: 21 }, { ...base, qty: 1.5 }, { ...base, note: '' }, { ...base, note: undefined }, { ...base, callsign: undefined },
      { ...base, gameId: randomUUID() }, { ...base, side: 'x' }, { ...base, kind: 'cards' }, { ...base, extra: 1 }, { ...base, amount: 5 }, { ...base, callsign: 'no spaces' }]) {
      assert.equal((await gift(admin, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await gift(admin, { ...base, callsign: 'Nobody1' })).status, 404);
    assert.equal((await gift(admin, { ...base, side: 'gm' })).body.error, 'gm_side_not_allowed'); // Ann is not a GM
    assert.equal((await t.db.pool.query('SELECT 1 FROM packs')).rowCount, 0);
    // the real gift
    const ok = await gift(admin, { ...base, key: 'gift-key-0001' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await t.db.pool.query('SELECT 1 FROM packs WHERE uid = $1 AND kind = $2 AND state = $3', [ann.uid, 'single', 'unopened'])).rowCount, 3);
    const au = await one(t, `SELECT actor, action, subject_id, detail FROM audit_log WHERE action = 'gift.packs'`);
    assert.deepEqual([au.actor, au.subject_id, au.detail.qty, au.detail.note, au.detail.recipients], [admin.uid, ok.body.giftId, 3, 'thanks for testing', [ann.uid]]);
    // the same key again: no second gift
    const rep = await gift(admin, { ...base, key: 'gift-key-0001' });
    assert.deepEqual([rep.status, rep.body.replayed, rep.body.giftId], [200, true, ok.body.giftId]);
    assert.equal((await t.db.pool.query('SELECT 1 FROM packs WHERE uid = $1', [ann.uid])).rowCount, 3);
    assert.equal((await t.db.pool.query(`SELECT 1 FROM audit_log WHERE action = 'gift.packs'`)).rowCount, 1);
    // GM-side packs to a coach
    assert.equal((await gift(admin, { ...base, side: 'gm', callsign: 'CoachCal', qty: 1 })).status, 200);
    // every human seat of a game; bots and the GM get none
    const { gameId, players } = await t.startedGame(2);
    const g = await t.call(admin, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 5, turnHours: 24, gmHero: 'the-tangled-core' });
    assert.equal(g.status, 200);
    const botGame = await t.call(coach, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 5, turnHours: 24, mode: 'play', hero: 'service-engineer', gmHero: 'the-tangled-core', bots: 2 });
    const toGame = await gift(admin, { kind: 'packs', side: 'player', qty: 2, gameId: botGame.body.gameId, note: 'game gift' });
    assert.equal(toGame.body.recipients, 1); // the coach's seat only: two bots and a bot GM are skipped
    assert.equal((await t.db.pool.query('SELECT 1 FROM packs WHERE uid = $1 AND side = $2', [coach.uid, 'player'])).rowCount, 2);
    assert.equal((await t.db.pool.query(`SELECT 1 FROM packs WHERE uid LIKE 'bot-%'`)).rowCount, 0);
    const toTable = await gift(admin, { kind: 'packs', side: 'player', qty: 1, gameId, note: 'table gift' });
    assert.equal(toTable.body.recipients, players.length);
    assert.equal((await gift(admin, { kind: 'packs', side: 'player', qty: 1, gameId: g.body.gameId, note: 'empty' })).body.error, 'no_recipients');
    assert.equal((await gift(admin, { kind: 'packs', side: 'player', qty: 1, gameId: randomUUID(), note: 'x' })).status, 404);
    // points
    assert.equal((await gift(admin, { kind: 'points', side: 'player', amount: 250, callsign: 'PlayerAnn', note: 'bonus' })).status, 200);
    assert.equal(await balance(t, ann), 250);
    assert.equal((await gift(admin, { kind: 'points', side: 'player', amount: 0, callsign: 'PlayerAnn', note: 'bonus' })).status, 400);
    assert.equal((await gift(admin, { kind: 'points', side: 'player', amount: -5, callsign: 'PlayerAnn', note: 'bonus' })).status, 400);
    assert.equal((await gift(coach, { kind: 'points', side: 'player', amount: 5, callsign: 'PlayerAnn', note: 'bonus' })).status, 403);
    assert.equal(await balance(t, ann), 250);
    const led = await one(t, `SELECT created_by, note, reason FROM points_ledger WHERE uid = $1`, [ann.uid]);
    assert.deepEqual(led, { created_by: admin.uid, note: 'bonus', reason: 'admin_grant' });
    // one audit row and one gifts row per successful gift: 2 callsign packs + 1 game(bot) + 1 table + 1 points
    assert.equal((await one(t, `SELECT count(*)::int n FROM audit_log WHERE action IN ('gift.packs', 'gift.points')`)).n, 5);
    assert.equal((await one(t, `SELECT count(*)::int n FROM gifts`)).n, 5);
  } finally { await t.close(); }
});

test('collection routes need a session; writes are rate limited per account', { skip }, async () => {
  const t = await setup();
  try {
    for (const p of ['/api/collection', '/api/decks', '/api/packs', '/api/points']) assert.equal((await fetch(`${t.base}${p}`)).status, 401);
    const u = await t.user('PlayerAnn', ['free']);
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await t.call(u, `/api/decks/${randomUUID()}/delete`, {})).status;
    assert.equal(last, 429);
    assert.equal((await get(t, u, '/api/points')).status, 200); // reads are not limited by the write budget
  } finally { await t.close(); }
});


// ---------------------------------------------------------------- fairness (design §19.4, §21.4)

test('hero slots count the finished_player / finished_gm columns, not ledger rows; a finished game counts once', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('SlotSam', ['coach']);
    const heroes = Object.keys(content.starters.player);
    await pickFirst(t, u, heroes[0]);
    assert.equal((await get(t, u, '/api/collection')).body.heroSlots.player.allowed, 1);
    // ledger rows alone unlock nothing
    for (let i = 0; i < 3; i++) await t.db.pool.query(`INSERT INTO points_ledger (uid, pool, delta, reason, game_id, ref) VALUES ($1, 'player', 20, 'finish', $2, 'end')`, [u.uid, randomUUID()]);
    assert.equal((await get(t, u, '/api/collection')).body.heroSlots.player.allowed, 1);
    assert.equal((await t.call(u, '/api/heroes/pick', { side: 'player', hero: heroes[1] })).body.error, 'no_free_slot');
    // the columns do
    await t.db.pool.query('UPDATE accounts SET finished_player = 3, finished_gm = 8 WHERE uid = $1', [u.uid]);
    const c = await get(t, u, '/api/collection');
    assert.deepEqual([c.body.heroSlots.player.allowed, c.body.heroSlots.gm.allowed], [2, 3]);
    assert.equal((await t.call(u, '/api/heroes/pick', { side: 'player', hero: heroes[1] })).status, 200);
    assert.equal((await get(t, u, '/api/collection')).body.heroSlots.player.owned, 2);
  } finally { await t.close(); }
});

test('finishing a game increments the counters once per player and for the GM', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await oneRoundGame(t);
    const first = await t.onTurnSeat(gameId);
    await playRound(t, gm, players, gameId, { correct: [true, true], skip: [1 - first] });
    const fin = async (u: User) => (await one(t, 'SELECT finished_player p, finished_gm g FROM accounts WHERE uid = $1', [u.uid]));
    assert.deepEqual(await fin(players[first]!), { p: 1, g: 0 });
    assert.deepEqual(await fin(players[1 - first]!), { p: 0, g: 0 }); // skipped every turn: not finished
    assert.deepEqual(await fin(gm), { p: 0, g: 1 });
  } finally { await t.close(); }
});

test('GM uses the starter deck: defaults on for open games, off for member games; on ignores gmDeckId; the lobby switch swaps the deck', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCal', ['coach']);
    await get(t, coach, '/api/collection'); // the GM starter is granted at first sight
    const gmHero = 'the-tangled-core';
    const starter = content.starters.gm[gmHero]!;
    const custom = [...starter.slice(0, 39)];
    const mk = await t.call(coach, '/api/decks', { side: 'gm', hero: gmHero, name: 'Lean', cards: custom });
    assert.equal(mk.body.valid, true, JSON.stringify(mk.body));
    const base = { maxSeats: 3, difficulty: 'advanced', roundCap: 5, turnHours: 24 };
    const stateOf = async (id: string) => (await one(t, 'SELECT state FROM game_state WHERE game_id = $1', [id])).state;
    const settingsOf = async (id: string) => (await one(t, 'SELECT settings FROM games WHERE id = $1', [id])).settings;
    // open, no setting sent: on, and the chosen deck is ignored (the hero stays)
    const open = await t.call(coach, '/api/games', { ...base, type: 'open', gmDeckId: mk.body.id });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.equal((await settingsOf(open.body.gameId)).gmStarter, true);
    assert.deepEqual((await stateOf(open.body.gameId)).config.gmDeck, starter);
    // member: off by default, the chosen deck is used
    const member = await t.call(coach, '/api/games', { ...base, type: 'member', gmDeckId: mk.body.id });
    assert.equal((await settingsOf(member.body.gameId)).gmStarter, false);
    assert.deepEqual((await stateOf(member.body.gameId)).config.gmDeck, custom);
    // explicit settings win in both directions
    const off = await t.call(coach, '/api/games', { ...base, type: 'open', gmDeckId: mk.body.id, settings: { gmStarter: false } });
    assert.deepEqual((await stateOf(off.body.gameId)).config.gmDeck, custom);
    const on = await t.call(coach, '/api/games', { ...base, type: 'member', gmDeckId: mk.body.id, settings: { gmStarter: true } });
    assert.deepEqual((await stateOf(on.body.gameId)).config.gmDeck, starter);
    assert.equal((await t.call(coach, '/api/games', { ...base, type: 'open', gmHero: gmHero, settings: { gmStarter: 'yes' } })).status, 400);
    // the lobby switch on a game made with the custom deck swaps in the starter
    const sw = await t.call(coach, `/api/games/${off.body.gameId}/settings`, { gmStarter: true });
    assert.equal(sw.status, 200, JSON.stringify(sw.body));
    const st = await stateOf(off.body.gameId);
    assert.deepEqual(st.config.gmDeck, starter);
    assert.deepEqual(st.gmDeck.map((c: any) => c.defId).sort(), [...starter].sort());
    // bot GM (mode play) is unaffected: still the starter deck
    const play = await t.call(coach, '/api/games', { ...base, type: 'member', mode: 'play', bots: 1, hero: 'service-engineer', gmHero });
    assert.equal(play.status, 200, JSON.stringify(play.body));
  } finally { await t.close(); }
});

test('no starter card is an ultra (design §19: ultras come from packs only)', () => {
  for (const side of ['player', 'gm'] as const) {
    for (const [hero, deck] of Object.entries(content.starters[side])) {
      assert.deepEqual(deck.filter((id) => content.cards.get(id)!.rarity !== 'normal'), [], `${hero} starter holds a rare or ultra`);
    }
  }
});
