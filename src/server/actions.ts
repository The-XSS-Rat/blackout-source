// The action path (A §3.1-§3.5): one transaction per game action, idempotency, the actor from the seat,
// the deadline rows, and the quiz routes that are the only way beginTurn reaches the engine (A §10.1).
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.ts';
import { tx } from './db.ts';
import { HttpError, readJson, sendJson } from './http.ts';
import type { Req, Router } from './http.ts';
import { requireCsrf, requireRole, requireSession, SIGN_IN } from './auth/session.ts';
import { lockGame, save } from './games.ts';
import type { GamesDeps, GameRow } from './games.ts';
import { notify } from './hub.ts';
import { chooseQuestion, drawPerm, permutedOptions, QUIZ_SECONDS } from './quiz.ts';
import { responseView, viewerOf } from './views.ts';
import { readSettings, scheduleBots } from './bots.ts';
import { queueTurnMail } from './mail.ts';
import { applyActionInPlace } from '../rules/actions.ts';
import type { Action, Actor } from '../rules/actions.ts';
import { cryptoDice } from '../rules/dice.ts';
import type { GameState } from '../rules/state.ts';
import type { Viewer } from '../rules/views.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STALE_DAYS = 14;

// Exact fields per client-sendable action (A §3.2). 's' string, 'n' array of strings, 'i' small non-negative integer (a seat), 'o' optional string,
// 'oi' optional small integer, 'on' optional array of strings.
type Shape = Record<string, 's' | 'n' | 'i' | 'o' | 'oi' | 'on'>;
const PLAYER_ACTIONS: Record<string, Shape> = {
  combine: { recipe: 's', parts: 'n' }, queueFix: { iid: 's', target: 's' }, check: { iid: 's', target: 's' },
  utility: { iid: 's', seat: 'oi', order: 'on' }, resource: { iid: 's' }, equip: { iid: 's', replace: 'o' }, heroActive: { qid: 'o', seat: 'oi', order: 'on' }, release: { iids: 'n' }, endTurn: {},
  proposeTrade: { to: 'i', give: 'n', take: 'n' }, acceptTrade: { tradeId: 's' }, refuseTrade: { tradeId: 's' },
};
const GM_ACTIONS: Record<string, Shape> = {
  gmSnag: { iid: 's', target: 's' }, gmCounter: { iid: 's', qid: 's' }, gmRepair: { iid: 's', target: 's' }, gmResource: { iid: 's' }, gmInstall: { iid: 's', replace: 'o' }, gmHeroActive: { asset: 'o' }, gmRollback: { iid: 's', qid: 's' }, gmBlindSpot: { iid: 's', target: 's' },
  gmCombine: { recipe: 's', parts: 'n' }, gmRelease: { iids: 'n' }, gmEndTurn: {},
};

/** Strict check of a client action against its member of the union: known `t`, exactly its fields, bounded sizes. */
function parseAction(raw: unknown, actor: Actor): Action {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new HttpError(400, 'bad_action');
  const a = raw as Record<string, unknown>;
  const table = actor.kind === 'gm' ? GM_ACTIONS : PLAYER_ACTIONS;
  const t = a.t;
  if (typeof t !== 'string' || !Object.hasOwn(table, t)) throw new HttpError(400, 'bad_action');
  const shape = table[t]!;
  const keys = Object.keys(a).filter((k) => k !== 't');
  if (!keys.every((k) => Object.hasOwn(shape, k)) || !Object.entries(shape).every(([k, kind]) => kind.startsWith('o') || keys.includes(k))) throw new HttpError(400, 'bad_action');
  const str = (v: unknown) => typeof v === 'string' && v.length >= 1 && v.length <= 64;
  for (const [k, kind] of Object.entries(shape)) {
    const v = a[k];
    if (kind.startsWith('o') && !(k in a)) continue;
    const int = typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 20;
    const list = Array.isArray(v) && v.length <= 40 && v.every(str);
    const ok = kind === 'i' || kind === 'oi' ? int : kind === 's' || kind === 'o' ? str(v) : list;
    if (!ok) throw new HttpError(400, 'bad_action');
  }
  return a as unknown as Action;
}

/** Turn and GM deadline rows follow the phase; the due time only moves when the turn key changes (A §6.1). */
export async function setDeadlines(c: PoolClient, gameId: string, s: GameState): Promise<void> {
  if (s.phase === 'player_turn' || s.phase === 'gm_turn') {
    const live = s.phase === 'player_turn' ? 'turn' : 'gm';
    const dead = s.phase === 'player_turn' ? 'gm' : 'turn';
    const key = `${s.rotation}:${s.phase}:${s.turnIndex}`;
    await c.query('DELETE FROM deadlines WHERE game_id = $1 AND kind = $2', [gameId, dead]);
    await c.query(
      `INSERT INTO deadlines (game_id, kind, turn_key, due_at)
       SELECT $1, $2, $3, now() + make_interval(mins => coalesce(g.turn_minutes, g.turn_hours * 60)) FROM games g WHERE g.id = $1
       ON CONFLICT (game_id, kind) DO UPDATE SET turn_key = EXCLUDED.turn_key, due_at = EXCLUDED.due_at, claimed_until = NULL
         WHERE deadlines.turn_key IS DISTINCT FROM EXCLUDED.turn_key`,
      [gameId, live, key]);
  } else {
    await c.query(`DELETE FROM deadlines WHERE game_id = $1 AND kind IN ('turn', 'gm')`, [gameId]);
  }
  if (s.phase === 'ended' || s.phase === 'lobby') await c.query(`DELETE FROM deadlines WHERE game_id = $1 AND kind = 'stale'`, [gameId]);
  await scheduleBots(c, gameId, s);
  await queueTurnMail(c, gameId, s); // async games: "your turn" to whoever opted in
}

/** Every accepted player action pushes the stale deadline out by 14 days. */
export async function touchStale(c: PoolClient, gameId: string): Promise<void> {
  await c.query(
    `INSERT INTO deadlines (game_id, kind, due_at) VALUES ($1, 'stale', now() + make_interval(days => $2))
     ON CONFLICT (game_id, kind) DO UPDATE SET due_at = EXCLUDED.due_at, claimed_until = NULL`, [gameId, STALE_DAYS]);
}

/** Applies one action to the locked game and writes everything that follows from it. A rule error throws 422 and the caller's transaction rolls back. */
export async function applyAndSave(c: PoolClient, g: GameRow, actor: Actor, action: Action, deps: GamesDeps): Promise<GameState> {
  const out = applyActionInPlace(g.state, actor, action, deps.content, cryptoDice());
  if (!out.ok) throw new HttpError(422, out.error);
  await save(c, g, out.state, out.events);
  await setDeadlines(c, g.id, out.state);
  if (actor.kind === 'player') await touchStale(c, g.id);
  return out.state;
}

function gameId(req: Req): string {
  const id = req.params?.id ?? '';
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  return id;
}

/** The caller's actor and viewer, from games.gm_uid and the seats table only. No seat: 404. */
async function whoAmI(c: PoolClient, g: GameRow, uid: string): Promise<{ actor: Actor; viewer: Viewer }> {
  const viewer = await viewerOf(c, g.id, g.gm_uid, uid);
  if (!viewer || viewer.kind === 'admin') throw new HttpError(404, 'not_found');
  return { actor: viewer.kind === 'gm' ? { kind: 'gm' } : { kind: 'player', seat: viewer.seat }, viewer };
}

export function registerActions(router: Router, cfg: Config, pool: Pool, deps: GamesDeps): void {
  async function auth(req: Req) {
    const s = await requireSession(req, cfg, pool);
    requireCsrf(req, s, cfg);
    requireRole(s, SIGN_IN);
    return s;
  }

  router.post('/api/games/:id/actions', async (req, res) => {
    const s = await auth(req);
    const id = gameId(req);
    const b = await readJson(req, 16 * 1024); // unknown top-level fields (an "actor", say) are never read
    if (typeof b.key !== 'string' || b.key.length < 1 || b.key.length > 64) throw new HttpError(400, 'bad_body');
    const key = `${s.uid}:${b.key}`; // keys are per account within a game
    const view = await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      const { actor, viewer } = await whoAmI(c, g, s.uid);
      const dup = await c.query('SELECT 1 FROM action_keys WHERE game_id = $1 AND key = $2', [id, key]);
      if (dup.rowCount === 0) {
        const action = parseAction(b.action, actor);
        const state = await applyAndSave(c, g, actor, action, deps);
        await c.query(`INSERT INTO action_keys (game_id, key, result) VALUES ($1, $2, '{"ok":true}')`, [id, key]);
        return responseView(state, viewer);
      }
      return responseView(g.state, viewer); // the stored verdict, with the current view
    });
    notify(id);
    sendJson(res, 200, { ok: true, view });
  });

  /** A seat marked away comes back: only its own player can say so, and only for that seat. */
  router.post('/api/games/:id/back', async (req, res) => {
    const s = await auth(req);
    const id = gameId(req);
    await readJson(req, 256);
    const view = await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      const { actor, viewer } = await whoAmI(c, g, s.uid);
      if (actor.kind !== 'player') throw new HttpError(422, 'not_allowed');
      if (!g.state.seats[actor.seat]?.away) return responseView(g.state, viewer);
      return responseView(await applyAndSave(c, g, actor, { t: 'back' }, deps), viewer);
    });
    notify(id);
    sendJson(res, 200, { ok: true, view });
  });

  /** The seat on turn, before beginTurn; the turn key is `${rotation}:${seat}`. */
  function onTurn(g: GameRow, actor: Actor): { seat: number; turnKey: string } {
    const st = g.state;
    if (actor.kind !== 'player') throw new HttpError(422, 'not_allowed');
    if (st.phase !== 'player_turn') throw new HttpError(422, 'wrong_phase');
    if (st.turnOrder[st.turnIndex] !== actor.seat) throw new HttpError(422, 'not_your_turn');
    return { seat: actor.seat, turnKey: `${st.rotation}:${actor.seat}` };
  }

  router.post('/api/games/:id/quiz', async (req, res) => {
    const s = await auth(req);
    const id = gameId(req);
    await readJson(req, 256);
    const out = await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      const { actor, viewer } = await whoAmI(c, g, s.uid);
      const { seat, turnKey } = onTurn(g, actor);
      if (g.state.seats[seat]!.began) throw new HttpError(422, 'already_began');
      const row = (await c.query<{ question_id: string; perm: number[] }>('SELECT question_id, perm FROM quiz_served WHERE game_id = $1 AND turn_key = $2', [id, turnKey])).rows[0];
      let q = row ? deps.quiz.byId.get(row.question_id) : undefined;
      let perm = row?.perm ?? [0, 1, 2, 3];
      if (!row) {
        if (!readSettings(g.settings).quiz) { // quiz switched off for this game: the turn begins at once, without the bonus
          const state = await applyAndSave(c, g, actor, { t: 'beginTurn', quizCorrect: false }, deps);
          return { body: { question: null, view: responseView(state, viewer) }, changed: true };
        }
        const seen = new Set((await c.query<{ question_id: string }>('SELECT question_id FROM quiz_served WHERE game_id = $1 AND seat = $2', [id, seat])).rows.map((r) => r.question_id));
        q = chooseQuestion(deps.quiz, deps.content, g.state, seat, g.state.config.difficulty, seen);
        if (!q) { // no bank: the turn begins without the bonus (A §10.1)
          const state = await applyAndSave(c, g, actor, { t: 'beginTurn', quizCorrect: false }, deps);
          return { body: { question: null, view: responseView(state, viewer) }, changed: true };
        }
        perm = drawPerm();
        await c.query('INSERT INTO quiz_served (game_id, turn_key, seat, question_id, perm) VALUES ($1, $2, $3, $4, $5)', [id, turnKey, seat, q.id, perm]);
      }
      if (!q) throw new HttpError(409, 'question_gone');
      return { body: { questionId: q.id, text: q.text, options: permutedOptions(q, perm).options }, changed: false };
    });
    if (out.changed) notify(id);
    sendJson(res, 200, out.body);
  });

  router.post('/api/games/:id/quiz/answer', async (req, res) => {
    const s = await auth(req);
    const id = gameId(req);
    const b = await readJson(req, 512);
    if (typeof b.questionId !== 'string' || b.questionId.length > 100 || !Number.isInteger(b.choice) || (b.choice as number) < 0 || (b.choice as number) > 3) throw new HttpError(400, 'bad_body');
    const out = await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      const { actor, viewer } = await whoAmI(c, g, s.uid);
      if (actor.kind !== 'player') throw new HttpError(422, 'not_allowed');
      const turnKey = `${g.state.rotation}:${actor.seat}`;
      const row = (await c.query<{ question_id: string; perm: number[]; answered_at: Date | null; late: boolean }>(
        `SELECT question_id, perm, answered_at, (now() - served_at > make_interval(secs => $3)) AS late
           FROM quiz_served WHERE game_id = $1 AND turn_key = $2 FOR UPDATE`, [id, turnKey, QUIZ_SECONDS])).rows[0];
      const q = row ? deps.quiz.byId.get(row.question_id) : undefined;
      if (!row || !q) throw new HttpError(409, 'no_question');
      const { right } = permutedOptions(q, row.perm);
      const reveal = { rightChoice: right, explanation: q.explanation };
      if (row.answered_at) return { correct: false, ...reveal, view: responseView(g.state, viewer), changed: false }; // a second answer never applies anything
      onTurn(g, actor);
      const correct = b.questionId === row.question_id && !row.late && b.choice === right;
      await c.query('UPDATE quiz_served SET answered_at = now(), correct = $3 WHERE game_id = $1 AND turn_key = $2', [id, turnKey, correct]);
      const state = await applyAndSave(c, g, actor, { t: 'beginTurn', quizCorrect: correct }, deps);
      return { correct, ...reveal, view: responseView(state, viewer), changed: true };
    });
    if (out.changed) notify(id);
    const { changed: _changed, ...body } = out;
    sendJson(res, 200, body);
  });
}
