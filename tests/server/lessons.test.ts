// The player brain's lessons from people: rebuilt from ended games (people's seats only), shown to admins,
// and put in the system prompt when Claude plays a bot player (never the GM).
process.env.NODE_ENV = 'test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import { tick } from '../../src/server/scheduler.ts';
import { drainClaude } from '../../src/server/bots.ts';
import { playerLessons, forgetLessonsCache } from '../../src/server/lessons.ts';
import type { ClaudeLike } from '../../src/server/claude.ts';

const skip = await skipReason();
const KEY = 'sk-ant-api03-test-key-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-wxyz';

function fakeClient(systems: { gm: boolean; system: string }[]): ClaudeLike {
  return { beta: { messages: { async create(body) {
    const user = String(body.messages[0]!.content);
    const schema = (body.output_config?.format as { schema?: { properties?: Record<string, unknown> } } | undefined)?.schema;
    const quiz = !!schema?.properties && 'choice' in schema.properties;
    if (!quiz) systems.push({ gm: user.includes('You are the Game Master'), system: (body.system as { text: string }[] | undefined)?.map((b) => b.text).join('') ?? '' });
    const ids = [...user.matchAll(/^(m\d+): /gm)].map((m) => m[1]);
    const text = quiz ? JSON.stringify({ choice: 0 }) : JSON.stringify({ moves: ids.slice(0, 2), say: '' });
    return { id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text, citations: null }], stop_reason: 'end_turn' } as never;
  } } } };
}

test('lessons come from people fixing a mistake in ended games; admins see them; Claude players get them, the GM does not', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    const coach = await t.user('CoachCora', ['coach']);
    // Three people in one game: each fixes off-domain for a while, then switches to matching domains and does better.
    const { gameId } = await t.startedGame(3);
    let pos = 100_000;
    const add = async (event: object) => { await t.db.pool.query('INSERT INTO game_events (game_id, pos, event) VALUES ($1, $2, $3)', [gameId, pos, { seq: pos, ...event }]); pos++; };
    const resolved = (seat: number, goodMatch: boolean, damage: number) => add({
      type: 'fixResolved',
      all: { target: 'a1', card: 'c', rolls: { bonus: 0, fixPower: 50, snagPower: 20, d100: 10 }, crit: false, goodMatch, hitChance: 60, hit: damage > 0, damage, why: '', bonus: { fixPower: 0, dmg: 0 } },
      players: { seat, qid: `q${pos}`, mods: [], fired: [], rolledBack: false },
    });
    for (const seat of [0, 1, 2]) {
      for (let i = 0; i < 3; i++) await resolved(seat, false, 1);
      for (let i = 0; i < 3; i++) await resolved(seat, true, 5);
    }
    // Not ended yet: nothing is read.
    let r = await t.call(admin, '/api/admin/lessons/rebuild', {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.games, 0);
    await t.db.pool.query(`UPDATE games SET status = 'ended' WHERE id = $1`, [gameId]);
    await t.db.pool.query(`UPDATE game_state SET state = jsonb_set(state, '{winner}', '"gm"') WHERE game_id = $1`, [gameId]);

    assert.equal((await t.call(coach, '/api/admin/lessons/rebuild', {})).status, 403);
    assert.equal((await fetch(`${t.base}/api/admin/lessons`, { headers: { cookie: coach.cookie } })).status, 403);
    r = await t.call(admin, '/api/admin/lessons/rebuild', {});
    assert.equal(r.body.games, 1);
    const match = r.body.lessons.find((l: { pattern: string }) => l.pattern === 'match-domain');
    assert.deepEqual([match.validated, match.improvers, match.before, match.after], [true, 3, 1, 5]);
    // Aggregates only: nothing that names a person or a game.
    const stored = JSON.stringify((await t.db.pool.query('SELECT * FROM brain_lessons')).rows);
    for (const u of [admin, coach]) assert.ok(!stored.includes(u.uid));
    assert.ok(!stored.includes(gameId) && !stored.includes('Player0'));
    const listed = await fetch(`${t.base}/api/admin/lessons`, { headers: { cookie: admin.cookie } });
    assert.equal(((await listed.json()) as { lessons: unknown[] }).lessons.length, 3);

    forgetLessonsCache();
    const block = await playerLessons(t.db.pool);
    assert.match(block, /Lessons from people on this server/);
    assert.match(block, /went from 1\.0 to 5\.0/);

    // A Claude game: the bot players' system prompt carries the lessons, the GM's does not.
    await t.call(admin, '/api/admin/claude', { apiKey: KEY });
    const g = await t.call(admin, '/api/games', {
      mode: 'play', hero: 'service-engineer', type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 2, turnMinutes: 10,
      gmHero: 'the-tangled-core', bots: 2, settings: { botDelay: 0, claudeGm: true, claudePlayers: true, autopilot: true, quiz: false }, start: true,
    });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const seen: { gm: boolean; system: string }[] = [];
    const was = deps.claude!.makeClient;
    deps.claude!.makeClient = () => fakeClient(seen);
    try {
      // Bots act a minute on; the person's own turn times out (autopilot) a few hours on.
      for (let i = 0; i < 80 && (await t.stored(g.body.gameId)).state.phase !== 'ended'; i++) {
        await tick(t.db.pool, deps, new Date(Date.now() + (i % 8 === 7 ? 3 * 3600_000 : 60_000)));
        await drainClaude();
      }
    } finally { deps.claude!.makeClient = was; }
    const players = seen.filter((s) => !s.gm);
    const gms = seen.filter((s) => s.gm);
    assert.ok(players.length >= 1 && gms.length >= 1, `players ${players.length}, gm ${gms.length}`);
    for (const s of players) assert.match(s.system, /Lessons from people on this server/);
    for (const s of gms) assert.doesNotMatch(s.system, /Lessons from people on this server/);
  } finally { await t.close(); }
});
