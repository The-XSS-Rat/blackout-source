import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { setup } from './gameHarness.ts';
import { connect, sleep } from './wsHelpers.ts';

const skip = await skipReason();

test('chat: length, block list, rate limit, delivery to all subscribers, paging', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(2);
    const path = `/api/games/${gameId}/chat`;
    const cg = await connect(t.base, gm), c0 = await connect(t.base, players[0]!);
    cg.sub(gameId); c0.sub(gameId);
    await cg.waitFor((m) => m.t === 'view'); await c0.waitFor((m) => m.t === 'view');
    assert.equal((await t.call(players[0]!, path, { body: '' })).status, 400);
    assert.equal((await t.call(players[0]!, path, { body: '   ' })).status, 400);
    assert.equal((await t.call(players[0]!, path, { body: 'x'.repeat(501) })).status, 400);
    assert.equal((await t.call(players[0]!, path, { body: 5 })).status, 400);
    const bl = (await import('node:fs')).readFileSync('content/blocklist.txt', 'utf8').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#') && /^[a-z]{4,}$/.test(l));
    assert.ok(bl, 'blocklist has a plain word');
    const blocked = await t.call(players[0]!, path, { body: `you ${bl}` });
    assert.deepEqual([blocked.status, blocked.body], [422, { error: 'chat_blocked' }]);
    assert.equal((await t.call(players[0]!, path, { body: 'x'.repeat(500) })).status, 200);
    const fast = await t.call(players[0]!, path, { body: 'again' });
    assert.deepEqual([fast.status, fast.body], [429, { error: 'rate_limited' }]);
    assert.equal((await t.call(players[1]!, path, { body: 'hello team' })).status, 200); // another account is not limited
    for (const c of [cg, c0]) {
      const m = await c.waitFor((x) => x.t === 'chat' && x.body === 'hello team');
      assert.equal(m.callsign, 'Player1');
    }
    // a non-member cannot post or read
    const out = await t.user('Outsider', ['coach']);
    assert.equal((await t.call(out, path, { body: 'hi' })).status, 404);
    // paging: 60 messages, 50 per page
    for (let i = 0; i < 60; i++) await t.db.pool.query(`INSERT INTO chat (game_id, uid, body) VALUES ($1, $2, $3)`, [gameId, players[0]!.uid, `m${i}`]);
    const get = async (q = '') => (await (await fetch(`${t.base}${path}${q}`, { headers: { cookie: gm.cookie } })).json()) as { messages: { id: number; body: string }[] };
    const p1 = await get();
    assert.equal(p1.messages.length, 50);
    assert.equal(p1.messages.at(-1)!.body, 'm59');
    const p2 = await get(`?before=${p1.messages[0]!.id}`);
    assert.equal(p2.messages.length, 12); // 62 in all
    assert.ok(p2.messages.every((m) => m.id < p1.messages[0]!.id));
    await sleep(10);
    cg.close(); c0.close();
  } finally { await t.close(); }
});

test('chat: format characters and C1 controls are stripped before storing; an empty result is refused; hidden-word variants are blocked', { skip }, async () => {
  const t = await setup();
  try {
    const { players, gameId } = await t.startedGame(2);
    const path = `/api/games/${gameId}/chat`;
    const p = players[0]!;
    const stored = async () => (await t.db.pool.query('SELECT body FROM chat WHERE game_id = $1 ORDER BY id', [gameId])).rows.map((r) => r.body as string);
    const clear = () => t.db.pool.query('DELETE FROM chat WHERE game_id = $1', [gameId]); // the 3 s gap is per account
    assert.equal((await t.call(p, path, { body: 'h\u200bi\u202e \u0085there\u2066\ufeff' })).status, 200);
    assert.deepEqual(await stored(), ['hi there']);
    await clear();
    for (const body of ['\u200b', '\u202e\u200d\u0085\u009f', ' \u2060 ']) {
      assert.deepEqual((await t.call(p, path, { body })).body, { error: 'bad_body' }, JSON.stringify(body));
    }
    assert.deepEqual(await stored(), []);
    // the stripped text is what the block list sees: a zero-width gap does not hide a word, nor do dots or spaces
    for (const body of ['f\u200bu\u200bc\u200bk', 'f.u.c.k', 'f u c k', 's\u202eh1t']) {
      const r = await t.call(p, path, { body });
      assert.deepEqual([r.status, r.body], [422, { error: 'chat_blocked' }], JSON.stringify(body));
    }
    assert.deepEqual(await stored(), []);
  } finally { await t.close(); }
});
