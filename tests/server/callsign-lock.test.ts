// setCallsign with lockedWhileSeated: check and update are atomic and pair with the join's FOR SHARE lock on the account row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason, testDb } from './pg.ts';
import { setCallsign } from '../../src/server/accounts.ts';

const skip = await skipReason();

test('a seat in a running game refuses the rename, even when the join commits while the rename is waiting', { skip }, async () => {
  const db = await testDb();
  try {
    await db.pool.query(`insert into accounts (uid, roles, callsign) values ('gm1', '{member}', 'Gm1'), ('p1', '{member}', 'Pone')`);
    const gid = '00000000-0000-0000-0000-000000000001';
    await db.pool.query(`insert into games (id, type, max_seats, difficulty, gm_uid, status, created_by, content_hash) values ($1, 'open', 4, 'normal', 'gm1', 'active', 'gm1', 'c')`, [gid]);
    assert.equal(await setCallsign(db.pool, 'p1', 'Ptwo', { lockedWhileSeated: true }), 'ok');
    // a join holds the account row (FOR SHARE) while it inserts the seat; the rename must wait for it and then see the seat
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`select 1 from accounts where uid = 'p1' for share`);
      const rename = setCallsign(db.pool, 'p1', 'Pthree', { lockedWhileSeated: true });
      await new Promise((r) => setTimeout(r, 150));
      await c.query(`insert into seats (game_id, seat, uid, hero) values ($1, 0, 'p1', 'h')`, [gid]);
      await c.query('COMMIT');
      assert.equal(await rename, 'locked');
    } finally { c.release(); }
    assert.equal((await db.pool.query(`select callsign from accounts where uid = 'p1'`)).rows[0].callsign, 'Ptwo');
    assert.equal(await setCallsign(db.pool, 'nobody', 'Xyz', { lockedWhileSeated: true }), 'missing');
  } finally { await db.drop(); }
});
