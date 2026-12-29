import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';
import { connect, sleep } from './wsHelpers.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
let n = 0;
const key = () => `h-${++n}-${Math.random().toString(36).slice(2)}`;

async function beginTurn(t: T, gameId: string, p: User) {
  const q = await t.call(p, `/api/games/${gameId}/quiz`, {});
  assert.equal(q.status, 200, JSON.stringify(q.body));
  if (q.body.questionId) {
    const bank = deps.quiz.byId.get(q.body.questionId)!;
    const a = await t.call(p, `/api/games/${gameId}/quiz/answer`, { questionId: q.body.questionId, choice: q.body.options.indexOf(bank.options[bank.answer]) });
    assert.equal(a.status, 200);
  }
}

test('socket without cookie or with foreign Origin is refused', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Solo1', ['free']);
    await assert.rejects(connect(t.base, { ...u, cookie: '' }), (e: any) => e.status === 401);
    await assert.rejects(connect(t.base, u, 'https://evil.example'), (e: any) => e.status === 403);
    await assert.rejects(connect(t.base, u, null), (e: any) => e.status === 403);
    const ok = await connect(t.base, u);
    ok.close();
  } finally { await t.close(); }
});

test('subscribing to a game you are not in closes with 4403', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame(2);
    const stranger = await t.user('Stranger', ['coach']);
    const c = await connect(t.base, stranger);
    c.sub(gameId);
    assert.equal(await c.closed, 4403);
    const c2 = await connect(t.base, stranger);
    c2.sub('00000000-0000-0000-0000-000000000000');
    assert.equal(await c2.closed, 4403);
    assert.equal(c.msgs.length + c2.msgs.length, 0);
  } finally { await t.close(); }
});

test('each subscriber gets its own view; the GM view has no hands and no player iids', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(2);
    const cg = await connect(t.base, gm), c0 = await connect(t.base, players[0]!), c1 = await connect(t.base, players[1]!);
    for (const c of [cg, c0, c1]) c.sub(gameId);
    for (const c of [cg, c0, c1]) await c.waitFor((m) => m.t === 'view');
    const on = await t.onTurnSeat(gameId);
    await beginTurn(t, gameId, players[on]!);
    const mine = [c0, c1][on]!;
    const v = await mine.waitFor((m) => m.t === 'view' && m.view.me?.began === true);
    assert.ok(v.view.seats[on].hand.length > 0);
    await sleep(100);
    const gmText = cg.raw.join('\n');
    assert.ok(!/"hand"/.test(gmText) && !/"p\d+"/.test(gmText), 'GM stream leaks hands or player iids');
    assert.ok(cg.msgs.every((m) => m.t !== 'view' || (m.view.me === undefined && m.view.gmHand)));
    for (const c of [cg, c0, c1]) c.close();
  } finally { await t.close(); }
});

test('no push when the viewer view did not change; reconnect with a cursor gets only missed events', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(3);
    const cg = await connect(t.base, gm), c0 = await connect(t.base, players[0]!);
    cg.sub(gameId); c0.sub(gameId);
    await cg.waitFor((m) => m.t === 'view'); await c0.waitFor((m) => m.t === 'view');
    const on = await t.onTurnSeat(gameId);
    await beginTurn(t, gameId, players[on]!);
    await sleep(150);
    // an off-turn trade proposal: players see it, the GM's view and events are unchanged
    const proposer = players[(on + 1) % 3]!, target = (on + 2) % 3;
    const hands = (await t.stored(gameId)).state.seats;
    const give = [hands[(on + 1) % 3].hand[0].iid], take = [hands[target].hand[0].iid];
    const before = cg.msgs.length;
    const r = await t.call(proposer, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'proposeTrade', to: target, give, take } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await sleep(250);
    assert.equal(cg.msgs.length, before, 'GM received a push for a players-only change');
    // reconnect with a cursor
    const seen = c0.msgs.filter((m) => m.t === 'events').reduce((a, m) => a + m.events.length, 0);
    c0.close(); await c0.closed;
    await t.call(players[on]!, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'endTurn' } });
    const again = await connect(t.base, players[0]!);
    again.sub(gameId, seen);
    const ev = await again.waitFor((m) => m.t === 'events');
    assert.equal(ev.from, seen);
    assert.ok(ev.events.length >= 1 && ev.events[0].seq === seen + 1);
    cg.close(); again.close();
  } finally { await t.close(); }
});
