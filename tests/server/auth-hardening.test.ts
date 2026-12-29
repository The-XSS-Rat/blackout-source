import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/server/config.ts';
import { callsignValid, setCallsign } from '../../src/server/accounts.ts';
import { safeNext } from '../../src/server/auth/routes.ts';
import { seal, unseal, newSession } from '../../src/server/auth/session.ts';
import { testDb, skipReason } from './pg.ts';

const skip = await skipReason();
const KEY = Buffer.alloc(32, 5);
const goodEnv = { BLACKOUT_PUBLIC_ORIGIN: 'https://x.example', DATABASE_URL: 'postgres://x', BLACKOUT_SESSION_KEY: KEY.toString('base64'),
  BLACKOUT_OIDC_ISSUER: 'https://i.example/r', BLACKOUT_OIDC_CLIENT_ID: 'b', BLACKOUT_OIDC_CLIENT_SECRET: 's' };

test('BLACKOUT_SESSION_KEY_PREVIOUS: optional, strict base64, at least 32 bytes, never echoed', () => {
  assert.equal(loadConfig(goodEnv).sessionKeyPrevious, null);
  assert.equal(loadConfig({ ...goodEnv, BLACKOUT_SESSION_KEY_PREVIOUS: '' }).sessionKeyPrevious, null);
  const prev = Buffer.alloc(32, 8);
  assert.deepEqual(loadConfig({ ...goodEnv, BLACKOUT_SESSION_KEY_PREVIOUS: prev.toString('base64') }).sessionKeyPrevious, prev);
  for (const bad of ['c2VjcmV0', 'not base64 !!!' + 'A'.repeat(50), '$' + prev.toString('base64')]) {
    assert.throws(() => loadConfig({ ...goodEnv, BLACKOUT_SESSION_KEY_PREVIOUS: bad }),
      (e: Error) => /^config: BLACKOUT_SESSION_KEY_PREVIOUS (invalid|too short)$/.test(e.message) && !e.message.includes(bad));
  }
});

test('unseal tries the current key, then the previous; seal uses the current', () => {
  const OLD = Buffer.alloc(32, 7);
  const s = newSession('u', ['member'], 0);
  assert.equal(unseal(seal(s, OLD), [KEY, OLD])?.uid, 'u');
  assert.equal(unseal(seal(s, KEY), [KEY, OLD])?.uid, 'u');
  assert.equal(unseal(seal(s, OLD), KEY), null);
  assert.equal(unseal(seal(s, OLD), [KEY]), null);
  assert.equal(unseal(seal(s, Buffer.alloc(32, 1)), [KEY, OLD]), null);
});

test('a cookie MAC must be exactly 43 base64url characters in canonical form', () => {
  const s = newSession('u', ['member'], 0);
  const c = seal(s, KEY);
  const [body, mac] = c.split('.') as [string, string];
  assert.equal(mac.length, 43);
  assert.ok(unseal(c, KEY));
  assert.equal(unseal(`${body}.${mac}=`, KEY), null, 'padding');
  assert.equal(unseal(`${body}.${mac}A`, KEY), null, 'too long');
  assert.equal(unseal(`${body}.${mac.slice(0, 42)}`, KEY), null, 'too short');
  // the last character carries 4 unused bits: a sibling that decodes to the same bytes is still refused
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const i = alpha.indexOf(mac[42]!);
  const sibling = alpha[(i & ~15) | ((i & 15) ^ 1)]!;
  assert.equal(Buffer.from(mac.slice(0, 42) + sibling, 'base64url').equals(Buffer.from(mac, 'base64url')), true, 'sibling decodes alike');
  assert.equal(unseal(`${body}.${mac.slice(0, 42)}${sibling}`, KEY), null, 'non-canonical');
  assert.equal(unseal(`${body}.${mac.replace(/./, '+')}`, KEY), null, 'not base64url');
});

test('reserved callsigns: normalised substring and exact rules', () => {
  for (const bad of ['xssrat_', 'The_XSSRat', 'Admin1', 'W3sley', 'Moderator_', 'GM_', 'gamemaster', 'g-m', 'B0T', 'Auto', 'my-staff', 'Blackout1', 'SYSTEM', 'x5srat', 'Gamemaster7', 'a_d_m_1_n']) {
    assert.equal(callsignValid(bad), false, bad);
  }
  for (const ok of ['Robotics', 'Autumn', 'Gemma', 'Rat_Pack-1', 'Ratty', 'Botany']) assert.equal(callsignValid(ok), true, ok);
});

test('block list uses the same normalisation (false positives such as Scunthorpe are a known limit)', () => {
  for (const bad of ['f_u_c_k', 'sh1t', 'xxFUCKxx', 'F-u-C-k', 'h1tler', 'n4zi']) assert.equal(callsignValid(bad), false, bad);
  assert.equal(callsignValid('Cheshire'), true);
});

test('next: whitelist, no //, no percent-escapes for non-ASCII or control characters', () => {
  assert.equal(safeNext('/g/abc-1_2.x~y?a=b&c=%20d'), '/g/abc-1_2.x~y?a=b&c=%20d');
  for (const bad of ['/%E2%80%A8', '/%EF%BC%8Fevil.com', '/%00', '/%0d%0a', '/%7F', '/%zz', '/%4', '//x', '/a b', '/a"b', '/a<b>', "/a'b", '/a;b', '/a#b', '/é']) {
    assert.equal(safeNext(bad), '/', bad);
  }
});

test('setCallsign fails closed when no account row was updated', { skip }, async () => {
  const db = await testDb();
  try {
    assert.equal(await setCallsign(db.pool, 'no-such-uid', 'Ghost'), 'missing');
    await db.pool.query(`insert into accounts (uid, roles) values ('u1', '{member}')`);
    assert.equal(await setCallsign(db.pool, 'u1', 'Ghost'), 'ok');
  } finally { await db.drop(); }
});
