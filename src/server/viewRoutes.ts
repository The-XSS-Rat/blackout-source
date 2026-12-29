// GET /api/games/:id: the caller's own view (seated player or GM) plus the chat tail and the table's callsigns.
// GET /api/admin/games/:id: the admin view for an admin who has no part in the game; every use is recorded (A §3.5).
// Views come only from viewFor.
import type { Pool } from 'pg';
import type { Config } from './config.ts';
import { tx } from './db.ts';
import { HttpError, sendJson } from './http.ts';
import type { Router } from './http.ts';
import { requireFreshRoles, requireRole, requireSession, SIGN_IN } from './auth/session.ts';
import { chatPage } from './chat.ts';
import { loadFullState, tableNames, viewerOf } from './views.ts';
import { viewFor } from '../rules/views.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function registerViews(router: Router, cfg: Config, pool: Pool): void {
  router.get('/api/games/:id', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, SIGN_IN);
    const id = req.params?.id ?? '';
    if (!UUID.test(id)) throw new HttpError(404, 'not_found');
    const g = (await pool.query<{ gm_uid: string }>('SELECT gm_uid FROM games WHERE id = $1', [id])).rows[0];
    // seated players and the GM only: everyone else, an admin included, gets 404 here
    const viewer = g ? await viewerOf(pool, id, g.gm_uid, s.uid) : null;
    if (!viewer) throw new HttpError(404, 'not_found');
    const state = await loadFullState(pool, id);
    if (!state) throw new HttpError(404, 'not_found');
    sendJson(res, 200, { view: viewFor(state, viewer), chatTail: await chatPage(pool, id), ...await tableNames(pool, id) });
  });

  router.get('/api/admin/games/:id', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, ['admin']);
    requireFreshRoles(s);
    const id = req.params?.id ?? '';
    if (!UUID.test(id)) throw new HttpError(404, 'not_found');
    await tx(pool, async (c) => {
      // FOR SHARE: a join (FOR UPDATE on the same row) and this check cannot interleave, so an admin cannot view and also take a seat
      const g = (await c.query<{ gm_uid: string }>('SELECT gm_uid FROM games WHERE id = $1 FOR SHARE', [id])).rows[0];
      if (!g || await viewerOf(c, id, g.gm_uid, s.uid)) throw new HttpError(404, 'not_found'); // GM or seated: use the normal route
      await c.query('INSERT INTO game_admin_views (game_id, uid) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, s.uid]);
    });
    const state = await loadFullState(pool, id);
    if (!state) throw new HttpError(404, 'not_found');
    sendJson(res, 200, { view: viewFor(state, { kind: 'admin' }), chatTail: [], ...await tableNames(pool, id) });
  });
}
