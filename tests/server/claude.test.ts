// Claude as bot players and bot GM: the admin key routes, and whole games driven by a fake Claude client.
process.env.NODE_ENV = 'test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import { tick } from '../../src/server/scheduler.ts';
import { drainClaude } from '../../src/server/bots.ts';
import type { ClaudeLike } from '../../src/server/claude.ts';
import { RESERVE_MICRO, costMicro, reserveCall } from '../../src/server/claude.ts';
import { gmMoves, playerMoves } from '../../src/rules/moves.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
const KEY = 'sk-ant-api03-test-key-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-wxyz';

interface Seen { body: Record<string, any> }

/** A fake client: answers quizzes with option 0 and plays the first two moves it is offered, with a line of table talk. */
function fakeClient(seen: Seen[], opts: { fail?: boolean } = {}): ClaudeLike {
  return {
    beta: {
      messages: {
        async create(body) {
          seen.push({ body: body as unknown as Record<string, any> });
          if (opts.fail) throw new Error('network down');
          const schema = (body.output_config?.format as { schema?: { properties?: Record<string, unknown> } } | undefined)?.schema;
          let text: string;
          if (schema?.properties && 'choice' in schema.properties) text = JSON.stringify({ choice: 0 });
          else {
            const user = String(body.messages[0]!.content);
            const ids = [...user.matchAll(/^(m\d+): /gm)].map((m) => m[1]);
            text = JSON.stringify({ moves: [ids[0], ids[1], 'm999'].filter(Boolean), say: 'Good luck, have fun!' });
          }
          return { id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text, citations: null }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as never;
        },
      },
    },
  };
}

/** Ticks the scheduler past every bot delay and waits for Claude calls, until the game ends or nothing moves. */
async function drive(t: T, id: string, max = 600): Promise<void> {
  let idle = 0;
  for (let i = 0; i < max && idle < 3; i++) {
    const before = (await t.stored(id)).version;
    await tick(t.db.pool, deps, new Date(Date.now() + 60_000));
    await drainClaude();
    const st = await t.stored(id);
    if (st.state.phase === 'ended') return;
    idle = st.version === before ? idle + 1 : 0;
  }
}

async function withFake<R>(client: ClaudeLike, fn: () => Promise<R>): Promise<R> {
  const was = deps.claude!.makeClient;
  deps.claude!.makeClient = () => client;
  try { return await fn(); } finally { deps.claude!.makeClient = was; }
}

test('admins save, see and remove the Claude key; nobody reads it back; settings need a key', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    const coach = await t.user('CoachCora', ['coach']);
    const get = async (u: { cookie: string }, path: string) => {
      const r = await fetch(`${t.base}${path}`, { headers: { cookie: u.cookie } });
      return { status: r.status, text: await r.text() };
    };
    assert.equal((await get(coach, '/api/admin/claude')).status, 403);
    assert.equal((await t.call(coach, '/api/admin/claude', { apiKey: KEY })).status, 403);
    assert.equal(JSON.parse((await get(coach, '/api/claude')).text).available, false);
    // no key: a game cannot switch Claude on
    const g = await t.call(coach, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 3, turnHours: 24, gmHero: 'the-tangled-core' });
    const id = g.body.gameId as string;
    assert.deepEqual([(await t.call(coach, `/api/games/${id}/settings`, { claudePlayers: true })).status], [422]);
    const noKey = await t.call(coach, '/api/games', { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 3, turnHours: 24, gmHero: 'the-tangled-core', settings: { claudeGm: true } });
    assert.deepEqual([noKey.status, noKey.body.error], [422, 'no_claude_key']);

    assert.equal((await t.call(admin, '/api/admin/claude', { apiKey: 'not-a-key' })).status, 400);
    const saved = await t.call(admin, '/api/admin/claude', { apiKey: KEY });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.configured, saved.body.source, saved.body.hint], [true, 'saved', 'wxyz']);
    const status = await get(admin, '/api/admin/claude');
    assert.ok(!status.text.includes(KEY.slice(7, 30)), 'the key is never sent back');
    const row = (await t.db.pool.query(`select box from app_secrets`)).rows[0];
    assert.ok(!Buffer.from(row.box).toString('latin1').includes('test-key'), 'stored sealed');
    assert.equal(JSON.parse((await get(coach, '/api/claude')).text).available, true);
    assert.equal((await t.call(coach, `/api/games/${id}/settings`, { claudePlayers: true, claudeGm: true })).status, 200);

    const seen: Seen[] = [];
    const ok = await withFake(fakeClient(seen), () => t.call(admin, '/api/admin/claude/test', {}));
    assert.deepEqual(ok.body, { ok: true });
    const bad = await withFake(fakeClient([], { fail: true }), () => t.call(admin, '/api/admin/claude/test', {}));
    assert.deepEqual(bad.body, { ok: false, error: 'claude_error' });

    const removed = await t.call(admin, '/api/admin/claude/remove', {});
    assert.equal(removed.body.configured, false);
  } finally { await t.close(); }
});

test('Claude plays the bot seats and the bot GM from their own views, talks at the table, and the game ends', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    await t.call(admin, '/api/admin/claude', { apiKey: KEY });
    const g = await t.call(admin, '/api/games', {
      mode: 'play', hero: 'service-engineer', type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 2, turnMinutes: 10,
      gmHero: 'the-tangled-core', bots: 2, settings: { botDelay: 0, claudeGm: true, claudePlayers: true, autopilot: true }, start: true,
    });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const id = g.body.gameId as string;
    const seen: Seen[] = [];
    await withFake(fakeClient(seen), async () => {
      for (let i = 0; i < 6; i++) {
        await drive(t, id);
        const st = (await t.stored(id)).state;
        if (st.phase === 'ended') break;
        // the person's own turn: let the timer run out (autopilot plays it with the built-in bot)
        await tick(t.db.pool, deps, new Date(Date.now() + 3 * 3600_000));
      }
    });
    const end = (await t.stored(id)).state;
    assert.equal(end.phase, 'ended', `phase ${end.phase} round ${end.rotation}`);
    assert.ok(seen.length >= 3, `Claude was asked ${seen.length} times`);
    for (const s of seen) {
      assert.equal(s.body.model, 'claude-opus-5-5');
      assert.equal(s.body.output_config.effort, 'low');
      assert.equal(s.body.fallbacks, 'default');
    }
    const prompts = seen.map((s) => String(s.body.messages[0].content));
    const playerTurns = prompts.filter((p) => p.includes('You are a player'));
    const gmTurns = prompts.filter((p) => p.includes('You are the Game Master'));
    assert.ok(playerTurns.length >= 1 && gmTurns.length >= 1, `player ${playerTurns.length}, gm ${gmTurns.length}`);
    assert.ok(playerTurns.every((p) => !p.includes('THE GEM')), 'a player prompt never says where the Gem is');
    assert.ok(gmTurns.some((p) => p.includes('THE GEM')), 'the GM knows where its Gem is');
    // the bots spoke in the public chat, as themselves
    const chat = (await t.db.pool.query(`select c.body, a.bot from chat c join accounts a on a.uid = c.uid where c.game_id = $1`, [id])).rows;
    assert.ok(chat.length >= 1 && chat.every((r) => r.bot && r.body === 'Good luck, have fun!'));
    // Claude's chosen moves reached the engine
    const queued = (await t.db.pool.query(`select count(*)::int n from game_events where game_id = $1 and event->>'type' in ('fixQueued', 'snagPlaced', 'checkUsed', 'resourceUsed', 'fixCountered', 'assetRepaired', 'gmResourceUsed')`, [id])).rows[0].n;
    assert.ok(queued >= 1, 'moves were played');
  } finally { await t.close(); }
});

test('a failing Claude call falls back to the built-in bot, so the game never stalls', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    await t.call(admin, '/api/admin/claude', { apiKey: KEY });
    const g = await t.call(admin, '/api/games', {
      type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 2, turnMinutes: 10, gmHero: 'the-tangled-core',
      bots: 3, settings: { gmMode: 'auto', botDelay: 0, claudeGm: true, claudePlayers: true }, start: true,
    });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const id = g.body.gameId as string;
    const seen: Seen[] = [];
    await withFake(fakeClient(seen, { fail: true }), () => drive(t, id));
    assert.equal((await t.stored(id)).state.phase, 'ended');
    assert.ok(seen.length >= 1, 'Claude was tried');
  } finally { await t.close(); }
});

test('move lists come from the role\'s own view: players never get a GM move, every move is a real action', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame(2);
    const { state } = await t.stored(gameId);
    const seat = state.turnOrder[state.turnIndex];
    assert.deepEqual(playerMoves(state, seat, deps.content), [], 'nothing before the turn begins');
    state.seats[seat].began = true;
    const moves = playerMoves(state, seat, deps.content);
    assert.ok(moves.length > 0);
    assert.ok(moves.every((m) => ['queueFix', 'check', 'resource', 'combine'].includes(m.action.t)));
    assert.equal(new Set(moves.map((m) => m.id)).size, moves.length);
    assert.deepEqual(gmMoves(state, deps.content), [], 'not the GM turn');
  } finally { await t.close(); }
});

async function getJson(t: T, u: { cookie: string }, path: string): Promise<{ status: number; body: any }> {
  const r = await fetch(`${t.base}${path}`, { headers: { cookie: u.cookie } });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const BOT_GAME = { type: 'open', maxSeats: 3, difficulty: 'beginner', roundCap: 2, turnMinutes: 10, gmHero: 'the-tangled-core', bots: 3, settings: { gmMode: 'auto', botDelay: 0, claudeGm: true, claudePlayers: true }, start: true };

test('cap hit: the built-in bot plays, Claude is never called, and admins see the notice', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    await t.call(admin, '/api/admin/claude', { apiKey: KEY });
    const set = await t.call(admin, '/api/admin/claude/budget', { gameCapMicro: 0 });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const g = await t.call(admin, '/api/games', BOT_GAME);
    const id = g.body.gameId as string;
    const seen: Seen[] = [];
    await withFake(fakeClient(seen), () => drive(t, id));
    assert.equal(seen.length, 0, 'no Claude call was made');
    assert.equal((await t.stored(id)).state.phase, 'ended', 'the built-in bot finished the game');
    const b = await getJson(t, admin, '/api/admin/claude/budget');
    assert.equal(b.body.lastHit.kind, 'game');
    assert.equal(b.body.lastHit.gameId, id);
    assert.equal(b.body.monthSpendMicro, 0);
  } finally { await t.close(); }
});

test('month cap also stops Claude; spend is recorded per call and shown to admins', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    await t.call(admin, '/api/admin/claude', { apiKey: KEY });
    const g = await t.call(admin, '/api/games', BOT_GAME);
    const id = g.body.gameId as string;
    const seen: Seen[] = [];
    await withFake(fakeClient(seen), () => drive(t, id));
    assert.ok(seen.length >= 1);
    const rows = (await t.db.pool.query(`select count(*)::int n, sum(cost_micro)::int cost, bool_or(pending) p from claude_usage where game_id = $1`, [id])).rows[0];
    assert.equal(rows.n, seen.length);
    assert.equal(rows.cost, seen.length * costMicro({ input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }));
    assert.equal(rows.p, false);
    const b = await getJson(t, admin, '/api/admin/claude/budget');
    assert.equal(b.status, 200);
    assert.equal(b.body.monthSpendMicro, rows.cost);
    assert.deepEqual(b.body.caps, { gameCapMicro: 1_000_000, monthCapMicro: 20_000_000 });
    assert.equal(b.body.lastHit, null);
    // a month cap just under what is spent: the next reservation is refused
    await t.call(admin, '/api/admin/claude/budget', { monthCapMicro: rows.cost });
    const r = await reserveCall(t.db.pool, id);
    assert.deepEqual(r, { ok: false, hit: 'month' });
    assert.equal((await getJson(t, admin, '/api/admin/claude/budget')).body.lastHit.kind, 'month');
  } finally { await t.close(); }
});

test('two calls at once cannot both slip under a cap', { skip }, async () => {
  const t = await setup();
  try {
    const { gameId } = await t.startedGame(2);
    await t.db.pool.query('update claude_budget set game_cap_micro = $1', [RESERVE_MICRO * 2 - 1]);
    const rs = await Promise.all(Array.from({ length: 6 }, () => reserveCall(t.db.pool, gameId)));
    assert.equal(rs.filter((r) => r.ok).length, 1);
  } finally { await t.close(); }
});

test('only admins read or change the caps; a change is logged in audit_log', { skip }, async () => {
  const t = await setup();
  try {
    const admin = await t.user('AdminAda', ['admin']);
    const coach = await t.user('CoachCora', ['coach']);
    assert.equal((await getJson(t, coach, '/api/admin/claude/budget')).status, 403);
    assert.equal((await t.call(coach, '/api/admin/claude/budget', { gameCapMicro: 99_000_000 })).status, 403);
    assert.equal((await t.call(admin, '/api/admin/claude/budget', { gameCapMicro: -1 })).status, 400);
    assert.equal((await t.call(admin, '/api/admin/claude/budget', { monthCapMicro: '5' })).status, 400);
    const ok = await t.call(admin, '/api/admin/claude/budget', { gameCapMicro: 2_000_000, monthCapMicro: 30_000_000 });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.caps, { gameCapMicro: 2_000_000, monthCapMicro: 30_000_000 });
    const log = (await t.db.pool.query(`select actor, detail from audit_log where action = 'claude.budget.set'`)).rows;
    assert.equal(log.length, 1);
    assert.equal(log[0].actor, admin.uid);
    assert.deepEqual(log[0].detail.before, { gameCapMicro: 1_000_000, monthCapMicro: 20_000_000 });
  } finally { await t.close(); }
});
