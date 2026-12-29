import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { loadConfig, loadMailConfig } from '../../src/server/config.ts';
import { createApp } from '../../src/server/main.ts';
import { addressOk, compose, keycloakDirectory, mailOff, mailOn, mailTick, message, smtpMailer, TURN_DELAY_SECONDS } from '../../src/server/mail.ts';
import type { Directory, Mailer } from '../../src/server/mail.ts';
import { skipReason, testDb } from './pg.ts';
import { setup } from './gameHarness.ts';
import { startFakeIssuer } from './fakeIssuer.ts';

const skip = await skipReason();
const KEY = Buffer.alloc(32, 3);
const ORIGIN = 'https://blackout.example';
const ADDR = 'gm.person@example.org';

function fakes(book: Record<string, string>) {
  const sent: { to: string; subject: string; text: string }[] = [];
  const mailer: Mailer = { async send(to, subject, text) { sent.push({ to, subject, text }); } };
  const directory: Directory = { async emailOf(sub) { return book[sub] ?? null; } };
  return { sent, deps: { mailer, directory, dataKey: KEY, publicOrigin: ORIGIN } };
}

// ---- pure parts ------------------------------------------------------------------------------------------------------------------

test('addresses: header injection and junk are refused', () => {
  assert.equal(addressOk('a.b@example.org'), true);
  for (const bad of ['a@b', 'a@example.org\r\nBcc: x@y.z', '<a@example.org>', 'a b@example.org', '', 'a@-x.org', 42]) assert.equal(addressOk(bad), false, String(bad));
});

test('message: CRLF lines, dot-stuffing, encoded non-ASCII subject, terminator', () => {
  const m = message('from@example.org', 'to@example.org', 'Zürich turn', 'line one\n.hidden\nend', new Date(0));
  assert.match(m, /^From: Blackout <from@example.org>\r\nTo: <to@example.org>\r\nSubject: =\?UTF-8\?B\?/);
  assert.ok(m.includes('\r\n\r\nline one\r\n..hidden\r\nend\r\n.'));
  assert.ok(m.endsWith('\r\n.'));
  assert.ok(!/[^\r]\n/.test(m), 'every newline is CRLF');
});

test('compose: only while the alert still holds', () => {
  const st = (phase: string, extra: Record<string, unknown> = {}) => ({ phase, rotation: 2, turnIndex: 1, seats: [{}, {}], ...extra }) as any;
  const ctx = (state: unknown) => ({ mail_alerts: true, kc_ref: Buffer.alloc(40), max_seats: 2, state: state as any, due_at: new Date('2026-12-20T10:00:00Z') });
  const turn = { id: '1', uid: 'u', game_id: 'g', kind: 'turn' as const, turn_key: '2:player_turn:1', attempts: 0 };
  const ok = compose(turn, ctx(st('player_turn')), ORIGIN)!;
  assert.equal(ok.subject, 'Blackout: it is your turn');
  assert.ok(ok.text.includes(`${ORIGIN}/play/g`) && ok.text.includes('2026-12-20 10:00 UTC'));
  assert.equal(compose(turn, ctx(st('player_turn', { turnIndex: 0 })), ORIGIN), null, 'turn moved on');
  assert.equal(compose(turn, ctx(st('ended')), ORIGIN), null);
  assert.equal(compose(turn, { ...ctx(st('player_turn')), mail_alerts: false }, ORIGIN), null, 'alerts turned off');
  const lobby = { ...turn, kind: 'lobby_full' as const, turn_key: '' };
  assert.equal(compose(lobby, ctx(st('lobby')), ORIGIN)!.subject, 'Blackout: your lobby is full');
  assert.equal(compose(lobby, ctx(st('lobby', { seats: [{}] })), ORIGIN), null, 'someone left');
  assert.equal(compose(lobby, ctx(st('player_turn')), ORIGIN), null, 'already started');
});

test('mail config: off unless every part is set; admin base from the issuer', () => {
  const env = { BLACKOUT_SMTP_HOST: 'mail-relay.example.org', BLACKOUT_MAIL_FROM: 'noreply@example.org', BLACKOUT_KC_ADMIN_CLIENT_ID: 'blackout-mailer', BLACKOUT_KC_ADMIN_CLIENT_SECRET: 's' };
  assert.equal(loadMailConfig({ ...env, BLACKOUT_SMTP_HOST: '' }, 'https://kc.example/realms/labs'), null);
  assert.equal(loadMailConfig(env, null), null);
  const m = loadMailConfig(env, 'https://kc.example/realms/labs')!;
  assert.equal(m.directory.adminBase, 'https://kc.example/admin/realms/labs');
  assert.equal(m.smtp.port, 2525);
  assert.throws(() => loadMailConfig({ ...env, BLACKOUT_MAIL_FROM: 'x\r\n@y' }, 'https://kc.example/realms/labs'));
});

test('keycloak directory: only a verified address of an enabled account', async () => {
  const calls: string[] = [];
  const users: Record<string, unknown> = {
    'a-1': { email: 'a@example.org', emailVerified: true, enabled: true },
    'b-2': { email: 'b@example.org', emailVerified: false, enabled: true },
    'c-3': { email: 'c@example.org', emailVerified: true, enabled: false },
  };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push(url);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/.well-known/openid-configuration')) return json({ token_endpoint: 'https://kc.example/realms/labs/protocol/openid-connect/token' });
    if (url.endsWith('/token')) {
      assert.equal(new URLSearchParams(String(init?.body)).get('grant_type'), 'client_credentials');
      return json({ access_token: 't', expires_in: 300 });
    }
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer t');
    const id = decodeURIComponent(url.split('/users/')[1]!);
    return id in users ? json(users[id]) : json({}, 404);
  }) as typeof fetch;
  const d = keycloakDirectory({ issuer: 'https://kc.example/realms/labs', adminBase: 'https://kc.example/admin/realms/labs', clientId: 'm', clientSecret: 's' }, fetchFn);
  assert.equal(await d.emailOf('a-1'), 'a@example.org');
  assert.equal(await d.emailOf('b-2'), null);
  assert.equal(await d.emailOf('c-3'), null);
  assert.equal(await d.emailOf('nobody'), null);
  assert.equal(await d.emailOf('../x'), null, 'a malformed id never reaches Keycloak');
  assert.equal(calls.filter((u) => u.endsWith('/token')).length, 1, 'the token is reused');
});

test('smtp: AUTH PLAIN, one recipient, the message and QUIT', async () => {
  const seen: string[] = [];
  const srv = createServer((sock) => {
    let buf = '', data = false;
    sock.write('220 relay ready\r\n');
    sock.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) { if (line === '.') { data = false; sock.write('250 queued\r\n'); } else seen.push(`DATA:${line}`); continue; }
        seen.push(line);
        if (line.startsWith('EHLO')) sock.write('250-relay\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN')) sock.write('235 ok\r\n');
        else if (line.startsWith('MAIL') || line.startsWith('RCPT')) sock.write('250 ok\r\n');
        else if (line === 'DATA') { data = true; sock.write('354 go\r\n'); }
        else if (line === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const m = smtpMailer({ host: '127.0.0.1', port: (srv.address() as AddressInfo).port, user: 'blackout', password: 'pw', from: 'noreply@example.org' });
    await m.send('to@example.org', 'Blackout: it is your turn', 'Hello\n.dot');
    assert.equal(seen[1], `AUTH PLAIN ${Buffer.from('\u0000blackout\u0000pw').toString('base64')}`);
    assert.ok(seen.includes('MAIL FROM:<noreply@example.org>') && seen.includes('RCPT TO:<to@example.org>'));
    assert.ok(seen.includes('DATA:Subject: Blackout: it is your turn') && seen.includes('DATA:..dot'));
    assert.equal(seen.at(-1), 'QUIT');
    await assert.rejects(m.send('to@example.org\r\nRCPT TO:<x@y.z>', 's', 't'), /bad recipient/);
  } finally { srv.close(); }
});

// ---- with Postgres ---------------------------------------------------------------------------------------------------------------

test('async game: lobby full to the GM, turn alerts to opted-in players only, nothing for a normal game', { skip }, async () => {
  const t = await setup();
  try {
    const pool = t.db.pool;
    const gm = await t.user('AsyncGm', ['coach']);
    const p0 = await t.user('AsyncP0', ['free']), p1 = await t.user('AsyncP1', ['free']);
    await mailOn(pool, gm.uid, 'kc-gm', KEY);
    await mailOn(pool, p0.uid, 'kc-p0', KEY); // p1 never opts in
    const { sent, deps } = fakes({ 'kc-gm': ADDR, 'kc-p0': 'p0@example.org', 'kc-p1': 'p1@example.org' });

    const mk = async (async: boolean) => {
      const g = await t.call(gm, '/api/games', { type: 'open', maxSeats: 2, difficulty: 'beginner', roundCap: 10, turnHours: 24, gmHero: 'the-tangled-core', settings: { async, quiz: false } });
      assert.equal(g.status, 200, JSON.stringify(g.body));
      const inv = await t.call(gm, `/api/games/${g.body.gameId}/invites`, { uses: 5, expiresDays: 7 });
      const code = (inv.body.url as string).split('/join/')[1]!;
      for (const p of [p0, p1]) assert.equal((await t.call(p, `/api/invites/${code}/join`, { hero: 'service-engineer' })).status, 200);
      return g.body.gameId as string;
    };

    const plain = await mk(false);
    assert.equal((await pool.query('SELECT count(*)::int n FROM mail_outbox WHERE game_id = $1', [plain])).rows[0].n, 0, 'not async: nothing queued');

    const id = await mk(true);
    const q = async () => (await pool.query('SELECT uid, kind, turn_key FROM mail_outbox WHERE game_id = $1 ORDER BY id', [id])).rows;
    assert.deepEqual((await q()).map((r) => [r.uid, r.kind]), [[gm.uid, 'lobby_full']]);
    assert.equal(await mailTick(pool, deps), 1);
    assert.deepEqual(sent.map((m) => [m.to, m.subject]), [[ADDR, 'Blackout: your lobby is full']]);
    assert.ok(sent[0]!.text.includes(`${ORIGIN}/play/${id}`));
    assert.equal((await q()).length, 0, 'a sent alert is deleted');

    assert.equal((await t.call(gm, `/api/games/${id}/start`, {})).status, 200);
    const on = await t.onTurnSeat(id);
    const who = (await pool.query('SELECT uid FROM seats WHERE game_id = $1 AND seat = $2', [id, on])).rows[0].uid;
    const rows = await q();
    if (who === p0.uid) {
      assert.deepEqual(rows.map((r) => r.kind), ['turn']);
      assert.equal(await mailTick(pool, deps), 0, 'not before the delay');
      const later = new Date(Date.now() + (TURN_DELAY_SECONDS + 5) * 1000);
      assert.equal(await mailTick(pool, deps, later), 1);
      assert.equal(sent.at(-1)!.to, 'p0@example.org');
      assert.equal(sent.at(-1)!.subject, 'Blackout: it is your turn');
    } else {
      assert.equal(rows.length, 0, 'p1 did not opt in: no alert');
    }

    // an alert for a turn that is over is dropped, not sent
    await pool.query(`INSERT INTO mail_outbox (uid, game_id, kind, turn_key, due_at) VALUES ($1, $2, 'turn', '99:player_turn:0', now())`, [p0.uid, id]);
    const before = sent.length;
    assert.equal(await mailTick(pool, deps, new Date(Date.now() + 10 * 60_000)), 0);
    assert.equal(sent.length, before);
    assert.equal((await q()).length, 0);

    // turning alerts off forgets the Keycloak id and what is waiting
    await pool.query(`INSERT INTO mail_outbox (uid, game_id, kind, turn_key, due_at) VALUES ($1, $2, 'turn', 'x', now())`, [p0.uid, id]);
    const off = await t.call(p0, '/api/me/mail', { on: false });
    assert.equal(off.status, 200);
    const acc = (await pool.query('SELECT mail_alerts, kc_ref FROM accounts WHERE uid = $1', [p0.uid])).rows[0];
    assert.deepEqual([acc.mail_alerts, acc.kc_ref], [false, null]);
    assert.equal((await pool.query('SELECT count(*)::int n FROM mail_outbox WHERE uid = $1', [p0.uid])).rows[0].n, 0);
    assert.equal((await t.call(p0, '/api/me/mail', { on: true })).status, 400, 'on only goes through Keycloak');

    // privacy: no address and no plain Keycloak id anywhere in the database
    const dump = JSON.stringify((await pool.query(`SELECT row_to_json(a)::text AS r FROM accounts a`)).rows)
      + JSON.stringify((await pool.query(`SELECT row_to_json(o)::text AS r FROM mail_outbox o`)).rows);
    for (const needle of [ADDR, 'p0@example.org', 'kc-gm', 'kc-p0']) assert.ok(!dump.includes(needle), needle);
  } finally { await t.close(); }
});

test('opt-in: /auth/login?mail=on stores the sealed Keycloak id; a plain sign-in does not', { skip }, async () => {
  const db = await testDb();
  const iss = await startFakeIssuer('blackout', 'test-client-secret');
  const cfg = loadConfig({
    BLACKOUT_PUBLIC_ORIGIN: ORIGIN, DATABASE_URL: db.url, BLACKOUT_SESSION_KEY: Buffer.alloc(32, 9).toString('base64'),
    BLACKOUT_OIDC_ISSUER: iss.issuer, BLACKOUT_OIDC_CLIENT_ID: iss.clientId, BLACKOUT_OIDC_CLIENT_SECRET: iss.clientSecret,
    BLACKOUT_SMTP_HOST: '127.0.0.1', BLACKOUT_MAIL_FROM: 'noreply@example.org', BLACKOUT_KC_ADMIN_CLIENT_ID: 'blackout-mailer', BLACKOUT_KC_ADMIN_CLIENT_SECRET: 'x',
  });
  assert.ok(cfg.mail);
  const server = createApp(db.pool, cfg);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0]?.split('=').slice(1).join('=');
  async function signIn(sub: string, query: string) {
    const lr = await fetch(`${base}/auth/login${query}`, { redirect: 'manual' });
    const loc = new URL(lr.headers.get('location')!);
    const code = iss.issueCode({ sub, roles: ['member'], nonce: loc.searchParams.get('nonce')!, challenge: loc.searchParams.get('code_challenge')! });
    const cb = await fetch(`${base}/auth/callback?code=${code}&state=${loc.searchParams.get('state')}`, { redirect: 'manual', headers: { cookie: `__Host-bo_login=${cookieOf(lr, '__Host-bo_login')}` } });
    assert.equal(cb.status, 302);
    return cookieOf(cb, '__Host-bo_session')!;
  }
  const row = async (sub: string) => (await db.pool.query('SELECT mail_alerts, kc_ref FROM accounts WHERE uid = $1', [createHash('sha256').update(sub).digest('hex')])).rows[0];
  try {
    await signIn('kc-plain', '');
    assert.deepEqual(Object.values(await row('kc-plain')), [false, null]);
    const session = await signIn('kc-opted', '?mail=on&next=/');
    const r = await row('kc-opted');
    assert.equal(r.mail_alerts, true);
    assert.ok(Buffer.isBuffer(r.kc_ref) && !r.kc_ref.toString('latin1').includes('kc-opted'), 'sealed, not plain');
    const me = await (await fetch(`${base}/api/me`, { headers: { cookie: `__Host-bo_session=${session}` } })).json() as Record<string, unknown>;
    assert.deepEqual([me.mailAlerts, me.mailAvailable], [true, true]);
  } finally {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    await iss.close(); await db.drop();
  }
});

test('mail off: account rows keep the constraint (alerts on iff a sealed id)', { skip }, async () => {
  const t = await setup();
  try {
    const u = await t.user('Constraint', ['free']);
    await assert.rejects(t.db.pool.query('UPDATE accounts SET mail_alerts = true WHERE uid = $1', [u.uid]));
    await mailOn(t.db.pool, u.uid, 'kc-x', KEY);
    await mailOff(t.db.pool, u.uid);
    assert.deepEqual(Object.values((await t.db.pool.query('SELECT mail_alerts, kc_ref FROM accounts WHERE uid = $1', [u.uid])).rows[0]), [false, null]);
  } finally { await t.close(); }
});
