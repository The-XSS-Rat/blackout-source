// E-mail alerts for async games : "your turn" to a player or the GM, "the lobby is full" to whoever runs the table.
// Opt-in per person. No address is stored: an opted-in account keeps its Keycloak id (the OIDC sub) sealed with the data key, and the
// sender asks Keycloak's admin API for the verified address at send time. The address lives in memory for one send and is never logged.
// Rows to send sit in mail_outbox, written in the same transaction as the game change; a loop sends them after the commit.
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import type { MailConfig } from './config.ts';
import { open, seal } from './claude.ts';
import type { GameState } from '../rules/state.ts';

/** A turn alert waits this long, so someone playing at the table now gets nothing (the turn has moved on by then). */
export const TURN_DELAY_SECONDS = 120;
const MAX_ATTEMPTS = 5;
const LEASE_SECONDS = 120;
const BATCH = 20;

export interface Mailer { send(to: string, subject: string, text: string): Promise<void> }
/** The person's verified e-mail address from the identity provider, or null (none, not verified, account disabled). */
export interface Directory { emailOf(sub: string): Promise<string | null> }
export interface MailDeps { mailer: Mailer; directory: Directory; dataKey: Buffer; publicOrigin: string }

const ADDRESS = /^[^\s<>@,;:"()\\[\]]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$/;
export const addressOk = (a: unknown): a is string => typeof a === 'string' && a.length <= 254 && ADDRESS.test(a);

export const sealRef = (dataKey: Buffer, sub: string): Buffer => seal(dataKey, sub);
export const openRef = (dataKey: Buffer, box: Buffer): string | null => open(dataKey, box);

// ---- opt-in ---------------------------------------------------------------------------------------------------------------------

export async function mailOn(c: Pool | PoolClient, uid: string, sub: string, dataKey: Buffer): Promise<void> {
  await c.query('UPDATE accounts SET mail_alerts = true, kc_ref = $2 WHERE uid = $1 AND NOT bot', [uid, sealRef(dataKey, sub)]);
}

/** Turning alerts off forgets the Keycloak id and every alert still waiting. */
export async function mailOff(c: Pool | PoolClient, uid: string): Promise<void> {
  await c.query('UPDATE accounts SET mail_alerts = false, kc_ref = NULL WHERE uid = $1', [uid]);
  await c.query('DELETE FROM mail_outbox WHERE uid = $1', [uid]);
}

// ---- queueing (inside the game's transaction) -----------------------------------------------------------------------------------

/** Called on every phase change (setDeadlines). Queues "your turn" for the person on turn, if the game is async and they opted in;
 *  drops alerts for turns that are over. Dedupe: one row per person, game and turn key. */
export async function queueTurnMail(c: PoolClient, gameId: string, s: GameState): Promise<void> {
  if (s.phase !== 'player_turn' && s.phase !== 'gm_turn') {
    await c.query(`DELETE FROM mail_outbox WHERE game_id = $1 AND kind = 'turn'`, [gameId]);
    return;
  }
  const key = `${s.rotation}:${s.phase}:${s.turnIndex}`;
  await c.query(`DELETE FROM mail_outbox WHERE game_id = $1 AND kind = 'turn' AND turn_key <> $2`, [gameId, key]);
  const seat = s.phase === 'player_turn' ? s.turnOrder[s.turnIndex] ?? -1 : -1;
  await c.query(
    `INSERT INTO mail_outbox (uid, game_id, kind, turn_key, due_at)
     SELECT a.uid, g.id, 'turn', $2, now() + make_interval(secs => $4)
       FROM games g JOIN accounts a ON a.uid = CASE WHEN $3::int < 0 THEN g.gm_uid ELSE (SELECT uid FROM seats WHERE game_id = g.id AND seat = $3) END
      WHERE g.id = $1 AND a.mail_alerts AND NOT a.bot AND coalesce((g.settings->>'async')::boolean, false)
        AND ($3::int >= 0 OR coalesce(g.settings->>'gmMode', 'manual') <> 'auto') -- a bot plays every GM turn: nothing to tell the GM
     ON CONFLICT DO NOTHING`, [gameId, key, seat, TURN_DELAY_SECONDS]);
}

/** After a join: when the lobby of an async game is now full, tell the person who runs the table (the GM, or the creator when a bot
 *  is the GM). At most once per game. */
export async function queueLobbyFull(c: PoolClient, gameId: string, s: GameState, maxSeats: number): Promise<void> {
  if (s.phase !== 'lobby' || s.seats.length < maxSeats) return;
  await c.query(
    `INSERT INTO mail_outbox (uid, game_id, kind, due_at)
     SELECT a.uid, g.id, 'lobby_full', now()
       FROM games g JOIN accounts gm ON gm.uid = g.gm_uid
       JOIN accounts a ON a.uid = CASE WHEN gm.bot THEN g.created_by ELSE g.gm_uid END
      WHERE g.id = $1 AND a.mail_alerts AND NOT a.bot AND coalesce((g.settings->>'async')::boolean, false)
     ON CONFLICT DO NOTHING`, [gameId]);
}

// ---- sending ----------------------------------------------------------------------------------------------------------------------

interface Row { id: string; uid: string; game_id: string; kind: 'turn' | 'lobby_full'; turn_key: string; attempts: number }
interface Ctx { mail_alerts: boolean; kc_ref: Buffer | null; max_seats: number; state: GameState | null; due_at: Date | null }

/** What to send for a row, or null when it is out of date (alerts off, turn over, lobby started or no longer full). */
export function compose(row: Row, ctx: Ctx, origin: string): { subject: string; text: string } | null {
  const s = ctx.state;
  if (!ctx.mail_alerts || !ctx.kc_ref || !s) return null;
  const link = `${origin}/play/${row.game_id}`;
  const foot = '\n\nYou get this because you turned on e-mail alerts in Blackout. Turn them off on the home page under "E-mail alerts".\n';
  if (row.kind === 'turn') {
    if ((s.phase !== 'player_turn' && s.phase !== 'gm_turn') || `${s.rotation}:${s.phase}:${s.turnIndex}` !== row.turn_key) return null;
    const gm = s.phase === 'gm_turn';
    const until = ctx.due_at ? `\nYour turn runs until ${ctx.due_at.toISOString().slice(0, 16).replace('T', ' ')} UTC.` : '';
    return {
      subject: gm ? 'Blackout: your Game Master turn' : 'Blackout: it is your turn',
      text: `${gm ? 'The players have moved. It is your turn as Game Master' : 'It is your turn'} in Blackout (round ${s.rotation}).${until}\n\nOpen the game: ${link}${foot}`,
    };
  }
  if (s.phase !== 'lobby' || s.seats.length < ctx.max_seats) return null;
  return {
    subject: 'Blackout: your lobby is full',
    text: `All ${ctx.max_seats} seats in your Blackout game are taken. Start it when you are ready.\n\nOpen the game: ${link}${foot}`,
  };
}

/** Claims due rows (a lease keeps a second pod away), then sends each one. Returns how many were sent. */
export async function mailTick(pool: Pool, deps: MailDeps, now: Date = new Date()): Promise<number> {
  const rows = (await pool.query<Row>(
    `UPDATE mail_outbox SET claimed_until = $1::timestamptz + make_interval(secs => $2)
      WHERE id IN (SELECT id FROM mail_outbox WHERE due_at <= $1 AND (claimed_until IS NULL OR claimed_until < $1)
                    ORDER BY due_at LIMIT $3 FOR UPDATE SKIP LOCKED)
      RETURNING id, uid, game_id, kind, turn_key, attempts`, [now, LEASE_SECONDS, BATCH])).rows;
  let sent = 0;
  for (const row of rows) {
    const drop = () => pool.query('DELETE FROM mail_outbox WHERE id = $1', [row.id]);
    try {
      const ctx = (await pool.query<Ctx>(
        `SELECT a.mail_alerts, a.kc_ref, g.max_seats, gs.state,
                (SELECT d.due_at FROM deadlines d WHERE d.game_id = g.id AND d.kind IN ('turn', 'gm') AND d.turn_key = $3 LIMIT 1) AS due_at
           FROM accounts a, games g JOIN game_state gs ON gs.game_id = g.id WHERE a.uid = $1 AND g.id = $2`,
        [row.uid, row.game_id, row.turn_key])).rows[0];
      const msg = ctx ? compose(row, ctx, deps.publicOrigin) : null;
      if (!msg) { await drop(); continue; }
      const sub = openRef(deps.dataKey, ctx!.kc_ref!);
      const to = sub ? await deps.directory.emailOf(sub) : null;
      if (!to || !addressOk(to)) { await drop(); continue; } // no verified address in Keycloak (or the data key changed): nothing to send
      await deps.mailer.send(to, msg.subject, msg.text);
      await drop();
      sent++;
    } catch (e) {
      // Error class only: messages can carry the address. The row is tried again later, at most MAX_ATTEMPTS times.
      console.error(`mail ${row.kind} ${e instanceof Error ? e.constructor.name : typeof e}`);
      if (row.attempts + 1 >= MAX_ATTEMPTS) await drop().catch(() => {});
      else await pool.query(`UPDATE mail_outbox SET attempts = attempts + 1, claimed_until = NULL, due_at = now() + make_interval(mins => 5 * (attempts + 1)) WHERE id = $1`, [row.id]).catch(() => {});
    }
  }
  return sent;
}

export function startMailer(pool: Pool, deps: MailDeps, everyMs = 15_000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    mailTick(pool, deps).catch(() => {}).finally(() => { busy = false; });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

// ---- Keycloak admin API -----------------------------------------------------------------------------------------------------------

const SUB = /^[A-Za-z0-9-]{1,64}$/;

/** Reads one user from Keycloak with a client-credentials token of a confidential client whose service account has `view-users`. */
export function keycloakDirectory(cfg: MailConfig['directory'], fetchFn: typeof fetch = fetch): Directory {
  let token: { value: string; until: number } | null = null;
  let tokenUrl: string | null = null;
  const get = async (url: string, init?: RequestInit): Promise<Response> => fetchFn(url, { ...init, signal: AbortSignal.timeout(6000), redirect: 'error' });
  async function bearer(): Promise<string> {
    if (token && token.until > Date.now()) return token.value;
    if (!tokenUrl) {
      const d = await (await get(`${cfg.issuer}/.well-known/openid-configuration`)).json() as { token_endpoint?: unknown };
      if (typeof d.token_endpoint !== 'string' || new URL(d.token_endpoint).origin !== new URL(cfg.issuer).origin) throw new Error('directory: bad discovery');
      tokenUrl = d.token_endpoint;
    }
    const r = await get(tokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.clientSecret }),
    });
    if (!r.ok) throw new Error(`directory: token ${r.status}`);
    const j = await r.json() as { access_token?: unknown; expires_in?: unknown };
    if (typeof j.access_token !== 'string') throw new Error('directory: no token');
    const life = typeof j.expires_in === 'number' ? j.expires_in : 60;
    token = { value: j.access_token, until: Date.now() + Math.max(0, life - 30) * 1000 };
    return token.value;
  }
  return {
    async emailOf(sub: string): Promise<string | null> {
      if (!SUB.test(sub)) return null;
      const r = await get(`${cfg.adminBase}/users/${encodeURIComponent(sub)}`, { headers: { authorization: `Bearer ${await bearer()}` } });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`directory: user ${r.status}`);
      const u = await r.json() as { email?: unknown; emailVerified?: unknown; enabled?: unknown };
      return u.enabled !== false && u.emailVerified === true && addressOk(u.email) ? u.email : null;
    },
  };
}

// ---- SMTP -------------------------------------------------------------------------------------------------------------------------

/** A small SMTP client for a mail relay: EHLO, optional AUTH PLAIN, one recipient, plain-text UTF-8 body. */
export function smtpMailer(cfg: MailConfig['smtp'], heloName = 'blackout'): Mailer {
  return {
    async send(to: string, subject: string, text: string): Promise<void> {
      if (!addressOk(to)) throw new Error('smtp: bad recipient');
      if (/[\r\n]/.test(subject)) throw new Error('smtp: bad subject');
      const sock = connect({ host: cfg.host, port: cfg.port });
      const conn = new SmtpConn(sock);
      try {
        await conn.ready();
        await conn.expect(220);
        await conn.cmd(`EHLO ${heloName}`, 250);
        if (cfg.user && cfg.password) {
          await conn.cmd(`AUTH PLAIN ${Buffer.from(`\u0000${cfg.user}\u0000${cfg.password}`).toString('base64')}`, 235);
        }
        await conn.cmd(`MAIL FROM:<${cfg.from}>`, 250);
        await conn.cmd(`RCPT TO:<${to}>`, 250, 251);
        await conn.cmd('DATA', 354);
        await conn.cmd(message(cfg.from, to, subject, text), 250);
        await conn.cmd('QUIT', 221).catch(() => {});
      } finally {
        sock.destroy();
      }
    },
  };
}

/** RFC 5322 message: encoded subject, quoted-printable-free 8bit body, CRLF line ends, dot-stuffed, ending in CRLF.CRLF. */
export function message(from: string, to: string, subject: string, text: string, date = new Date()): string {
  const enc = /^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`;
  const head = [
    `From: Blackout <${from}>`, `To: <${to}>`, `Subject: ${enc}`, `Date: ${date.toUTCString()}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', 'Auto-Submitted: auto-generated',
  ];
  const body = text.replace(/\r?\n/g, '\r\n').split('\r\n').map((l) => (l.startsWith('.') ? `.${l}` : l)).join('\r\n');
  return `${head.join('\r\n')}\r\n\r\n${body}\r\n.`;
}

class SmtpConn {
  private buf = '';
  private waiters: (() => void)[] = [];
  private err: Error | null = null;
  private sock: Socket;
  constructor(sock: Socket) {
    this.sock = sock;
    sock.setTimeout(15_000);
    sock.on('data', (d) => { this.buf += d.toString('utf8'); this.wake(); });
    sock.on('error', (e) => { this.err = e; this.wake(); });
    sock.on('timeout', () => { this.err = new Error('smtp: timeout'); sock.destroy(); this.wake(); });
    sock.on('close', () => { this.err ??= new Error('smtp: closed'); this.wake(); });
  }
  private wake(): void { const w = this.waiters; this.waiters = []; for (const f of w) f(); }
  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sock.once('connect', () => resolve());
      this.sock.once('error', reject);
    });
  }
  /** One full reply (the last line has a space after the code). */
  private async reply(): Promise<{ code: number }> {
    for (;;) {
      const lines = this.buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i]!) || /^\d{3}$/.test(lines[i]!)) {
          this.buf = lines.slice(i + 1).join('\r\n');
          return { code: Number(lines[i]!.slice(0, 3)) };
        }
      }
      if (this.err) throw this.err;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }
  async expect(...codes: number[]): Promise<void> {
    const r = await this.reply();
    if (!codes.includes(r.code)) throw new Error(`smtp: answered ${r.code}`);
  }
  async cmd(line: string, ...codes: number[]): Promise<void> {
    this.sock.write(`${line}\r\n`);
    await this.expect(...codes);
  }
}
