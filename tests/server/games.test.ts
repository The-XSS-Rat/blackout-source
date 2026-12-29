import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/server/config.ts';
import { createApp, loadGamesDeps } from '../../src/server/main.ts';
import { newSession, seal } from '../../src/server/auth/session.ts';
import { setCallsign, uidOf, upsertAccount } from '../../src/server/accounts.ts';
import { testDb, skipReason } from './pg.ts';

const skip = await skipReason();
const ORIGIN = 'https://blackout.example';
const KEY = Buffer.alloc(32, 7);
const deps = loadGamesDeps('content');

interface User { uid: string; cookie: string; csrf: string }

async function setup() {
  const db = await testDb();
  const cfg = loadConfig({
    BLACKOUT_PUBLIC_ORIGIN: ORIGIN, DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: KEY.toString('base64'),
    BLACKOUT_OIDC_ISSUER: 'http://127.0.0.1:1/realms/labs', BLACKOUT_OIDC_CLIENT_ID: 'blackout', BLACKOUT_OIDC_CLIENT_SECRET: 'x',
  });
  const server = createApp(db.pool, cfg, deps);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function user(name: string, roles: string[]): Promise<User> {
    const uid = uidOf(`games-test:${name}`);
    const epoch = await upsertAccount(db.pool, uid, roles);
    await setCallsign(db.pool, uid, name);
    const s = newSession(uid, roles, epoch);
    return { uid, cookie: `__Host-bo_session=${seal(s, cfg.sessionKey)}`, csrf: s.csrf };
  }
  const call = (u: User, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
    fetch(`${base}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: u.cookie, 'content-type': 'application/json', origin: ORIGIN, 'x-csrf-token': u.csrf },
    });
  const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, any> });
  const newGame = async (gm: User, over: Record<string, unknown> = {}) => {
    const r = await json(await call(gm, '/api/games', {
      type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 10, turnHours: 24, gmHero: 'the-tangled-core', ...over,
    }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.gameId as string;
  };
  const invite = async (gm: User, gameId: string, over: Record<string, unknown> = {}) => {
    const r = await json(await call(gm, `/api/games/${gameId}/invites`, { uses: 5, expiresDays: 7, note: 'test', ...over }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return (r.body.url as string).split('/join/')[1]!;
  };
  return { db, base, user, call, json, newGame, invite, async close() {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    await db.drop();
  } };
}

test('free account cannot create a game', { skip }, async () => {
  const t = await setup();
  try {
    const free = await t.user('FreeFiona', ['free']);
    const r = await t.json(await t.call(free, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 10, turnHours: 24, gmHero: 'the-tangled-core' }));
    assert.equal(r.status, 403);
    assert.equal((await t.db.pool.query('select count(*)::int n from games')).rows[0].n, 0);
  } finally { await t.close(); }
});

test('coach creates a game and is its GM; the stored state has no events and the content hash is pinned', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCarl', ['coach']);
    const id = await t.newGame(coach);
    const g = (await t.db.pool.query('select * from games where id = $1', [id])).rows[0];
    assert.equal(g.gm_uid, coach.uid);
    assert.equal(g.status, 'lobby');
    assert.equal(g.content_hash, deps.contentHash);
    const s = (await t.db.pool.query('select state from game_state where game_id = $1', [id])).rows[0].state;
    assert.equal(s.phase, 'lobby');
    assert.deepEqual(s.events, []);
    const list = await t.json(await t.call(coach, '/api/games'));
    assert.deepEqual(list.body, [{ gameId: id, type: 'open', status: 'lobby', role: 'gm', seats: 0, bots: 0, maxSeats: 4, rotation: 0, roundCap: 10, difficulty: 'beginner', gmBot: false, myTurn: false }]);
  } finally { await t.close(); }
});

test('invite code is stored only as a hash and shown once', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCarl', ['coach']);
    const id = await t.newGame(coach);
    const code = await t.invite(coach, id, { uses: 3, expiresDays: 2 });
    assert.ok(code.length >= 43);
    const rows = (await t.db.pool.query('select * from invites')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].code_hash, createHash('sha256').update(code).digest('hex'));
    assert.ok(!JSON.stringify(rows[0]).includes(code));
    assert.equal(rows[0].uses_left, 3);
    // nothing lists the code again
    const list = await t.call(coach, '/api/games');
    assert.ok(!(await list.text()).includes(code));
    // peek works and shows the hero choices
    const p = await t.json(await t.call(await t.user('FreeFiona', ['free']), `/api/invites/${code}`));
    assert.equal(p.status, 200);
    assert.equal(p.body.gameId, id);
    assert.equal(p.body.gmCallsign, 'CoachCarl');
    assert.equal(p.body.seatsLeft, 4);
    assert.ok(p.body.heroes.length >= 3);
    assert.deepEqual(Object.keys(p.body.heroes[0]).sort(), ['colours', 'id', 'name', 'passiveText']);
    assert.equal((await t.json(await t.call(coach, `/api/invites/${'A'.repeat(43)}`))).status, 404);
  } finally { await t.close(); }
});

test('joining: exhausted → 410, expired → 410, free on a member game → upgrade_required, same account twice → already_seated, GM cannot join', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCarl', ['coach']);
    const free = await t.user('FreeFiona', ['free']);
    const member = await t.user('MemberMo', ['member']);
    const other = await t.user('OtherOli', ['free']);

    const open = await t.newGame(coach);
    const one = await t.invite(coach, open, { uses: 1 });
    const ok = await t.json(await t.call(free, `/api/invites/${one}/join`, { hero: 'service-engineer' }));
    assert.deepEqual(ok.body, { gameId: open, seat: 0 });
    const gone = await t.json(await t.call(other, `/api/invites/${one}/join`, { hero: 'service-engineer' }));
    assert.deepEqual([gone.status, gone.body], [410, { error: 'invite_expired' }]);
    assert.equal((await t.json(await t.call(other, `/api/invites/${one}`))).status, 410);

    const many = await t.invite(coach, open, { uses: 5 });
    const again = await t.json(await t.call(free, `/api/invites/${many}/join`, { hero: 'network-operator' }));
    assert.deepEqual([again.status, again.body], [409, { error: 'already_seated' }]);
    const gm = await t.json(await t.call(coach, `/api/invites/${many}/join`, { hero: 'service-engineer' }));
    assert.deepEqual([gm.status, gm.body], [403, { error: 'gm_cannot_join' }]);
    assert.equal((await t.json(await t.call(other, `/api/invites/${many}/join`, { hero: 'nope' }))).status, 400);
    // a failed join leaves the use unspent
    assert.equal((await t.db.pool.query('select uses_left from invites where game_id=$1 order by uses_left desc limit 1', [open])).rows[0].uses_left, 5);

    await t.db.pool.query(`update invites set expires_at = now() - interval '1 minute' where code_hash = $1`, [createHash('sha256').update(many).digest('hex')]);
    const exp = await t.json(await t.call(other, `/api/invites/${many}/join`, { hero: 'service-engineer' }));
    assert.deepEqual([exp.status, exp.body], [410, { error: 'invite_expired' }]);

    const mg = await t.newGame(coach, { type: 'member', maxSeats: 3 });
    const mi = await t.invite(coach, mg);
    const up = await t.json(await t.call(free, `/api/invites/${mi}/join`, { hero: 'service-engineer' }));
    assert.deepEqual([up.status, up.body], [403, { error: 'upgrade_required' }]);
    assert.equal((await t.json(await t.call(member, `/api/invites/${mi}/join`, { hero: 'service-engineer' }))).status, 200);
    // the engine stored the seat and the join event; seats row matches
    const seats = (await t.db.pool.query('select seat, hero from seats where game_id = $1', [mg])).rows;
    assert.deepEqual(seats, [{ seat: 0, hero: 'service-engineer' }]);
    assert.equal((await t.db.pool.query('select count(*)::int n from game_events where game_id = $1', [mg])).rows[0].n, 1);
  } finally { await t.close(); }
});

test('concurrent joins on the last use: exactly one succeeds', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCarl', ['coach']);
    const id = await t.newGame(coach);
    const code = await t.invite(coach, id, { uses: 1 });
    const users = await Promise.all(['RaceA', 'RaceB', 'RaceC'].map((n) => t.user(n, ['free'])));
    const rs = await Promise.all(users.map((u) => t.call(u, `/api/invites/${code}/join`, { hero: 'service-engineer' })));
    const statuses = rs.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 410, 410]);
    assert.equal((await t.db.pool.query('select count(*)::int n from seats where game_id = $1', [id])).rows[0].n, 1);
    assert.equal((await t.db.pool.query('select uses_left from invites where game_id = $1', [id])).rows[0].uses_left, 0);
  } finally { await t.close(); }
});

test('start needs two players; start by a non-GM is refused; gem zone only in the lobby; admin ends', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCarl', ['coach']);
    const admin = await t.user('AdminAda', ['admin']);
    const p1 = await t.user('PlayerOne', ['free']);
    const p2 = await t.user('PlayerTwo', ['member']);
    const id = await t.newGame(coach);
    const code = await t.invite(coach, id);
    assert.equal((await t.json(await t.call(p1, `/api/invites/${code}/join`, { hero: 'service-engineer' }))).status, 200);

    const early = await t.json(await t.call(coach, `/api/games/${id}/start`, {}));
    assert.deepEqual([early.status, early.body], [422, { error: 'not_enough_players' }]);
    assert.deepEqual((await t.json(await t.call(p1, `/api/games/${id}/start`, {}))).status, 403);
    assert.equal((await t.json(await t.call(p2, `/api/games/${id}/start`, {}))).status, 403); // role gate first: member cannot be GM

    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/gem-zone`, { zone: 'core' }))).status, 200);
    assert.equal((await t.db.pool.query('select state->\'config\'->>\'gemZone\' z from game_state where game_id=$1', [id])).rows[0].z, 'core');
    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/gem-zone`, { zone: null }))).status, 200);
    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/gem-zone`, { zone: 'moon' }))).body.error, 'not_allowed');
    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/gem-zone`, {}))).status, 400);

    assert.equal((await t.json(await t.call(p2, `/api/invites/${code}/join`, { hero: 'network-operator' }))).status, 200);
    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/start`, {}))).status, 200);
    const g = (await t.db.pool.query('select status from games where id = $1', [id])).rows[0];
    assert.equal(g.status, 'active');
    const d = (await t.db.pool.query('select kind, turn_key, due_at > now() + interval \'23 hours\' as far from deadlines where game_id = $1 and kind <> \'stale\'', [id])).rows;
    assert.equal(d.length, 1);
    assert.equal(d[0].kind, 'turn');
    assert.equal(d[0].turn_key, '1:player_turn:0');
    assert.equal(d[0].far, true);
    const late = await t.json(await t.call(coach, `/api/games/${id}/gem-zone`, { zone: 'access' }));
    assert.deepEqual([late.status, late.body], [422, { error: 'wrong_phase' }]);

    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/end`, {}))).status, 403); // coach is not admin
    assert.equal((await t.json(await t.call(admin, `/api/games/${id}/end`, {}))).status, 200);
    assert.equal((await t.db.pool.query('select status from games where id = $1', [id])).rows[0].status, 'ended');
    assert.equal((await t.db.pool.query('select count(*)::int n from deadlines where game_id = $1', [id])).rows[0].n, 0);
  } finally { await t.close(); }
});

test('list shows only my games; a game whose content hash changed answers 409 content_changed', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCarl', ['coach']);
    const coach2 = await t.user('CoachCora', ['coach']);
    const p = await t.user('PlayerOne', ['free']);
    const stranger = await t.user('Stranger1', ['free']);
    const g1 = await t.newGame(coach);
    const g2 = await t.newGame(coach2);
    const code = await t.invite(coach2, g2);
    await t.call(p, `/api/invites/${code}/join`, { hero: 'service-engineer' });
    const mine = await t.json(await t.call(p, '/api/games'));
    assert.deepEqual(mine.body, [{ gameId: g2, type: 'open', status: 'lobby', role: 'player', seats: 1, bots: 0, maxSeats: 4, rotation: 0, roundCap: 10, difficulty: 'beginner', gmBot: false, myTurn: false }]);
    assert.deepEqual((await t.json(await t.call(stranger, '/api/games'))).body, []);
    assert.deepEqual((await t.json(await t.call(coach, '/api/games'))).body.map((g: any) => g.gameId), [g1]);
    // not a participant → 404, not 403
    assert.equal((await t.json(await t.call(coach, `/api/games/${g2}/start`, {}))).status, 404);
    await t.db.pool.query(`update games set content_hash = 'old' where id = $1`, [g1]);
    const r = await t.json(await t.call(coach, `/api/games/${g1}/start`, {}));
    assert.deepEqual([r.status, r.body], [409, { error: 'content_changed' }]);
  } finally { await t.close(); }
});

test('state-changing routes need CSRF and Origin; an admin outside the game can mint invites, a player cannot', { skip }, async () => {
  const t = await setup();
  try {
    const coach = await t.user('CoachCarl', ['coach']);
    const admin = await t.user('AdminAda', ['admin']);
    const id = await t.newGame(coach);
    const bad = await fetch(`${t.base}/api/games/${id}/invites`, {
      method: 'POST', headers: { cookie: coach.cookie, 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ uses: 1, expiresDays: 1 }),
    });
    assert.equal(bad.status, 403);
    assert.equal((await t.json(await t.call(admin, `/api/games/${id}/invites`, { uses: 1, expiresDays: 1 }))).status, 200);
    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/invites`, { uses: 21, expiresDays: 1 }))).status, 400);
    assert.equal((await t.json(await t.call(coach, `/api/games/${id}/invites`, { uses: 1, expiresDays: 31 }))).status, 400);
  } finally { await t.close(); }
});

test('role-dependent routes refuse a session whose roles are older than 12 hours (reauth_required)', { skip }, async () => {
  const t = await setup();
  try {
    const uid = uidOf('games-test:StaleSam');
    const epoch = await upsertAccount(t.db.pool, uid, ['coach']);
    const old = newSession(uid, ['coach'], epoch, Date.now() - 13 * 3600_000);
    old.exp = Date.now() + 86400_000;
    const u = { uid, cookie: `__Host-bo_session=${seal(old, KEY)}`, csrf: old.csrf };
    const r = await t.json(await t.call(u, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 10, turnHours: 24, gmHero: 'the-tangled-core' }));
    assert.deepEqual([r.status, r.body], [401, { error: 'reauth_required' }]);
  } finally { await t.close(); }
});
