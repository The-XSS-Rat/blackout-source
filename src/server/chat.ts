// Public game chat (A §10.2, public channel only): seated players and the GM; stored outside the engine state.
import type { Pool } from 'pg';
import type { Config } from './config.ts';
import { textBlocked } from './accounts.ts';
import { HttpError, readJson, sendJson } from './http.ts';
import type { Req, Router } from './http.ts';
import { requireCsrf, requireRole, requireSession, SIGN_IN } from './auth/session.ts';
import { viewerOf } from './views.ts';
import { pushChat } from './hub.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CHAT_MAX = 500;
export const CHAT_GAP_SECONDS = 3;
const PAGE = 50;

export interface ChatMessage { id: number; callsign: string; body: string; at: string }

/** The newest `PAGE` visible messages older than `before` (if given), oldest first. */
export async function chatPage(pool: Pool, gameId: string, before?: number): Promise<ChatMessage[]> {
  const r = await pool.query<{ id: string; callsign: string | null; body: string; at: Date }>(
    `SELECT c.id, a.callsign, c.body, c.created_at AS at FROM chat c JOIN accounts a ON a.uid = c.uid
      WHERE c.game_id = $1 AND NOT c.hidden AND ($2::bigint IS NULL OR c.id < $2)
      ORDER BY c.id DESC LIMIT ${PAGE}`, [gameId, before ?? null]);
  return r.rows.reverse().map((m) => ({ id: Number(m.id), callsign: m.callsign ?? 'unknown', body: m.body, at: m.at.toISOString() }));
}

export function registerChat(router: Router, cfg: Config, pool: Pool): void {
  async function access(req: Req, write: boolean) {
    const s = await requireSession(req, cfg, pool);
    if (write) requireCsrf(req, s, cfg);
    requireRole(s, SIGN_IN);
    const id = req.params?.id ?? '';
    if (!UUID.test(id)) throw new HttpError(404, 'not_found');
    const g = (await pool.query<{ gm_uid: string }>('SELECT gm_uid FROM games WHERE id = $1', [id])).rows[0];
    const viewer = g ? await viewerOf(pool, id, g.gm_uid, s.uid) : null;
    if (!viewer) throw new HttpError(404, 'not_found');
    return { s, id };
  }

  router.post('/api/games/:id/chat', async (req, res) => {
    const { s, id } = await access(req, true);
    const b = await readJson(req, 2048);
    if (typeof b.body !== 'string') throw new HttpError(400, 'bad_body');
    // format characters (zero-width, bidi overrides) and C1 controls are stripped before anything is checked or stored
    const body = b.body.replace(/[\p{Cf}\u0080-\u009f]/gu, '').trim();
    if (body.length < 1 || body.length > CHAT_MAX || /[\u0000-\u001f\u007f]/.test(body)) throw new HttpError(400, 'bad_body');
    if (textBlocked(body)) throw new HttpError(422, 'chat_blocked');
    // one statement: the rate-limit check and the insert cannot interleave for the same account
    const r = await pool.query<{ created_at: Date }>(
      `INSERT INTO chat (game_id, uid, body)
       SELECT $1, $2, $3 WHERE NOT EXISTS (
         SELECT 1 FROM chat WHERE uid = $2 AND created_at > now() - make_interval(secs => $4))
       RETURNING created_at`, [id, s.uid, body, CHAT_GAP_SECONDS]);
    if (r.rowCount === 0) throw new HttpError(429, 'rate_limited');
    const cs = (await pool.query<{ callsign: string | null }>('SELECT callsign FROM accounts WHERE uid = $1', [s.uid])).rows[0]?.callsign ?? 'unknown';
    pushChat(id, { callsign: cs, body, at: r.rows[0]!.created_at.toISOString() });
    sendJson(res, 200, { ok: true });
  });

  router.get('/api/games/:id/chat', async (req, res) => {
    const { id } = await access(req, false);
    const raw = req.query?.get('before');
    let before: number | undefined;
    if (raw !== null && raw !== undefined) {
      if (!/^\d{1,15}$/.test(raw)) throw new HttpError(400, 'bad_body');
      before = Number(raw);
    }
    sendJson(res, 200, { messages: await chatPage(pool, id, before) });
  });
}
