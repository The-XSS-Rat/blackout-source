// Shared by the action and quiz tests: a server, a throwaway database, a coach GM and joined players.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/server/config.ts';
import { createApp, loadGamesDeps } from '../../src/server/main.ts';
import { newSession, seal } from '../../src/server/auth/session.ts';
import { setCallsign, uidOf, upsertAccount } from '../../src/server/accounts.ts';
import { testDb } from './pg.ts';

const ORIGIN = 'https://blackout.example';
export const deps = loadGamesDeps('content');
export interface User { uid: string; cookie: string; csrf: string }

export async function setup(env: Record<string, string> = {}) {
  const db = await testDb();
  const cfg = loadConfig({
    BLACKOUT_PUBLIC_ORIGIN: ORIGIN, DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: Buffer.alloc(32, 7).toString('base64'),
    BLACKOUT_OIDC_ISSUER: 'http://127.0.0.1:1/realms/labs', BLACKOUT_OIDC_CLIENT_ID: 'blackout', BLACKOUT_OIDC_CLIENT_SECRET: 'x', ...env,
  });
  const server = createApp(db.pool, cfg, deps);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function user(name: string, roles: string[]): Promise<User> {
    const uid = uidOf(`actions-test:${name}`);
    const epoch = await upsertAccount(db.pool, uid, roles);
    await setCallsign(db.pool, uid, name);
    const s = newSession(uid, roles, epoch);
    return { uid, cookie: `__Host-bo_session=${seal(s, cfg.sessionKey)}`, csrf: s.csrf };
  }
  const call = async (u: User, path: string, body: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
      headers: { cookie: u.cookie, 'content-type': 'application/json', origin: ORIGIN, 'x-csrf-token': u.csrf },
    });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  /** A started game: a coach GM and `n` players, seat i played by players[i]. */
  async function startedGame(n = 2, difficulty = 'beginner') {
    const gm = await user('CoachCarl', ['coach']);
    const g = await call(gm, '/api/games', { type: 'open', maxSeats: 4, difficulty, roundCap: 10, turnHours: 24, gmHero: 'the-tangled-core' });
    assert.equal(g.status, 200);
    const gameId = g.body.gameId as string;
    const inv = await call(gm, `/api/games/${gameId}/invites`, { uses: 5, expiresDays: 7 });
    const code = (inv.body.url as string).split('/join/')[1]!;
    const players: User[] = [];
    for (let i = 0; i < n; i++) {
      const p = await user(`Player${i}`, ['free']);
      const j = await call(p, `/api/invites/${code}/join`, { hero: 'service-engineer' });
      assert.equal(j.status, 200, JSON.stringify(j.body));
      players.push(p);
    }
    const st = await call(gm, `/api/games/${gameId}/start`, {});
    assert.equal(st.status, 200, JSON.stringify(st.body));
    return { gm, players, gameId };
  }
  const stored = async (gameId: string) => (await db.pool.query('select state, version from game_state where game_id = $1', [gameId])).rows[0] as { state: any; version: number };
  const eventCount = async (gameId: string) => (await db.pool.query('select count(*)::int n from game_events where game_id = $1', [gameId])).rows[0].n as number;
  const onTurnSeat = async (gameId: string) => { const { state } = await stored(gameId); return state.turnOrder[state.turnIndex] as number; };
  return { db, base, origin: ORIGIN, user, call, startedGame, stored, eventCount, onTurnSeat, async close() {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    await db.drop();
  } };
}
