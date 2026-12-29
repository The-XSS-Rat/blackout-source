// The New players guide: five short lessons, each a small bot game made for the signed-in account.
//   GET  /api/tutorial                 the lessons, which are done, and the game in progress for each
//   POST /api/tutorial/:lesson/start   a new lesson game for the caller (any earlier unfinished one is ended)
//   POST /api/tutorial/:lesson/complete  the lesson's final step was done: record it and close the game
// A lesson game is an ordinary game (same engine, viewFor and event path) with `config.tutorial` set: one human seat, a bot Game Master,
// no turn timer, no points (games.save skips them) and no place in "My games". The account in the session is the only one ever used:
// there is no way to name another player.
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.ts';
import { tx } from './db.ts';
import { HttpError, readJson, sendJson } from './http.ts';
import type { Req, Router } from './http.ts';
import { requireCsrf, requireFreshRoles, requireRole, requireSession, SIGN_IN } from './auth/session.ts';
import type { SessionData } from './auth/session.ts';
import { setDeadlines, touchStale } from './actions.ts';
import { createBotAccount, DEFAULT_SETTINGS, mergeSettings } from './bots.ts';
import { lockGame, save } from './games.ts';
import type { GameRow, GamesDeps } from './games.ts';
import { notify } from './hub.ts';
import { loadTutorial } from '../content/tutorial.ts';
import type { Lesson } from '../content/tutorial.ts';
import { RateLimiter } from './rateLimit.ts';
import { applyAction } from '../rules/actions.ts';
import type { Action, Actor } from '../rules/actions.ts';
import { cryptoDice } from '../rules/dice.ts';
import { createGame } from '../rules/state.ts';
import type { GameConfig, GameEvent, GameState } from '../rules/state.ts';

const START_RATE = { limit: 20, windowMs: 60_000, maxKeys: 10_000 } as const;

function apply(g: GameRow, actor: Actor, action: Action, deps: GamesDeps): { state: GameState; events: GameEvent[] } {
  const out = applyAction(g.state, actor, action, deps.content, cryptoDice());
  if (!out.ok) throw new HttpError(422, out.error);
  return { state: out.state, events: out.events };
}

/** Ends a lesson game (as an admin action of the engine would) and drops its deadlines. A game that is gone or already over is left alone. */
async function endLessonGame(c: PoolClient, gameId: string, deps: GamesDeps): Promise<void> {
  let g: GameRow;
  try { g = await lockGame(c, gameId, deps, true); } catch (e) { if (e instanceof HttpError) return; throw e; }
  if (g.status === 'ended' || !g.state.config.tutorial) return;
  const r = apply(g, { kind: 'admin' }, { t: 'endGame' }, deps);
  await save(c, g, r.state, r.events);
  await c.query('DELETE FROM deadlines WHERE game_id = $1', [gameId]);
}

/** A lesson game played to its end (a winner, and at least one fix that resolved) counts as done. A game that was closed because the
 *  player started another lesson, or that ran out on its timers without a move, does not. */
export async function settleLessons(pool: Pool, uid: string): Promise<void> {
  await pool.query(
    `UPDATE tutorial_progress p SET done_at = gs.updated_at, verified = true
       FROM games g JOIN game_state gs ON gs.game_id = g.id
      WHERE p.uid = $1 AND NOT p.verified AND g.id = p.game_id AND g.status = 'ended'
        AND EXISTS (SELECT 1 FROM game_events e WHERE e.game_id = g.id AND e.event->>'type' = 'fixResolved')
        AND EXISTS (SELECT 1 FROM game_events e WHERE e.game_id = g.id AND e.event->>'type' = 'gameEnded' AND e.event->'all'->>'winner' IS NOT NULL)`, [uid]);
}

export function registerTutorial(router: Router, cfg: Config, pool: Pool, deps: GamesDeps): void {
  const tutorial = (deps.tutorial ??= loadTutorial(process.env.BLACKOUT_CONTENT_DIR ?? 'content', deps.content));
  const { content } = deps;
  const gmHero = [...content.heroes.values()].find((h) => h.side === 'gm' && content.starters.gm[h.id]);
  const limiter = new RateLimiter(START_RATE);

  async function auth(req: Req, write: boolean): Promise<SessionData> {
    const s = await requireSession(req, cfg, pool);
    if (write) requireCsrf(req, s, cfg);
    requireRole(s, SIGN_IN);
    requireFreshRoles(s);
    return s;
  }

  function lessonOf(req: Req): Lesson {
    const n = Number(req.params?.lesson);
    const l = /^[0-9]{1,2}$/.test(req.params?.lesson ?? '') ? tutorial.lessons[n - 1] : undefined;
    if (!l) throw new HttpError(404, 'not_found');
    return l;
  }

  router.get('/api/tutorial', async (req, res) => {
    const s = await auth(req, false);
    await settleLessons(pool, s.uid);
    const rows = await pool.query<{ lesson: number; done: boolean; game_id: string | null; status: string | null }>(
      `SELECT p.lesson, (p.done_at IS NOT NULL) AS done, p.game_id, g.status FROM tutorial_progress p LEFT JOIN games g ON g.id = p.game_id WHERE p.uid = $1`, [s.uid]);
    const byLesson = new Map(rows.rows.map((r) => [r.lesson, r]));
    const finished = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM games g JOIN game_state gs ON gs.game_id = g.id
        WHERE g.status = 'ended' AND gs.state->'config'->'tutorial' IS NULL
          AND (g.gm_uid = $1 OR EXISTS (SELECT 1 FROM seats y WHERE y.game_id = g.id AND y.uid = $1))`, [s.uid]);
    sendJson(res, 200, {
      lessons: tutorial.lessons.map((l) => {
        const r = byLesson.get(l.id);
        return { lesson: l.id, title: l.title, blurb: l.blurb, done: r?.done === true, gameId: r?.game_id && r.status !== null && r.status !== 'ended' ? r.game_id : null };
      }),
      finishedGames: finished.rows[0]!.n,
    });
  });

  router.post('/api/tutorial/:lesson/start', async (req, res) => {
    const s = await auth(req, true);
    const lesson = lessonOf(req);
    await readJson(req, 256); // nothing in the body is read: the lesson comes from the path and the player from the session
    if (!limiter.hit(s.uid)) throw new HttpError(429, 'too_many_requests');
    if (!gmHero) throw new HttpError(500, 'internal');
    const settings = mergeSettings({ ...DEFAULT_SETTINGS }, { botSkill: 'easy', quiz: lesson.quiz, botDelay: 1, gmMode: 'manual', autopilot: false });
    const config: GameConfig = {
      type: 'member', maxSeats: 2, difficulty: lesson.difficulty, roundCap: lesson.roundCap, gmHero: gmHero.id, gmDeck: [...lesson.gmDeck],
      gemZone: lesson.gemZone, tutorial: { board: lesson.board },
    };
    let state: GameState;
    try { state = createGame(config, content); } catch { throw new HttpError(500, 'internal'); }
    const id = randomUUID();
    await tx(pool, async (c) => {
      // one lesson game at a time: an earlier unfinished one is closed so the table does not fill with abandoned games
      const old = await c.query<{ game_id: string }>('SELECT game_id FROM tutorial_progress WHERE uid = $1 AND game_id IS NOT NULL', [s.uid]);
      for (const o of old.rows) await endLessonGame(c, o.game_id, deps);
      const gmUid = await createBotAccount(c, 'Overseer');
      await c.query(
        `INSERT INTO games (id, type, max_seats, difficulty, round_cap, turn_hours, turn_minutes, gm_uid, gm_hero, created_by, content_hash, settings)
         VALUES ($1, 'member', 2, $2, $3, 72, 4320, $4, $5, $6, $7, $8)`,
        [id, lesson.difficulty, lesson.roundCap, gmUid, gmHero.id, s.uid, deps.contentHash, JSON.stringify(settings)]);
      await c.query('INSERT INTO game_state (game_id, state) VALUES ($1, $2)', [id, JSON.stringify(state)]);
      const g = await lockGame(c, id, deps);
      const joined = apply(g, { kind: 'system' }, { t: 'join', hero: lesson.hero, deck: [...lesson.deck] }, deps);
      await c.query('INSERT INTO seats (game_id, seat, uid, hero) VALUES ($1, 0, $2, $3)', [id, s.uid, lesson.hero]);
      await save(c, g, joined.state, joined.events);
      g.state = joined.state;
      const started = apply(g, { kind: 'gm' }, { t: 'start' }, deps);
      await save(c, g, started.state, started.events);
      await setDeadlines(c, id, started.state);
      await touchStale(c, id);
      await c.query(
        `INSERT INTO tutorial_progress (uid, lesson, game_id) VALUES ($1, $2, $3)
         ON CONFLICT (uid, lesson) DO UPDATE SET game_id = EXCLUDED.game_id, started_at = now()`, [s.uid, lesson.id, id]);
    });
    notify(id);
    sendJson(res, 200, { gameId: id, lesson: lesson.id });
  });

  router.post('/api/tutorial/:lesson/complete', async (req, res) => {
    const s = await auth(req, true);
    const lesson = lessonOf(req);
    await readJson(req, 256);
    let gameId = '';
    await tx(pool, async (c) => {
      const p = (await c.query<{ game_id: string | null }>('SELECT game_id FROM tutorial_progress WHERE uid = $1 AND lesson = $2 FOR UPDATE', [s.uid, lesson.id])).rows[0];
      if (!p?.game_id) throw new HttpError(404, 'not_found');
      // the lesson must really have been played: at least one fix resolved in the game (every lesson's last step comes after one)
      const played = await c.query(`SELECT 1 FROM game_events WHERE game_id = $1 AND event->>'type' = 'fixResolved' LIMIT 1`, [p.game_id]);
      if (played.rowCount === 0) throw new HttpError(409, 'not_finished');
      await c.query('UPDATE tutorial_progress SET done_at = CASE WHEN verified THEN done_at ELSE now() END, verified = true WHERE uid = $1 AND lesson = $2', [s.uid, lesson.id]);
      await endLessonGame(c, p.game_id, deps);
      gameId = p.game_id;
    });
    notify(gameId);
    sendJson(res, 200, { ok: true, next: lesson.id < tutorial.lessons.length ? lesson.id + 1 : null });
  });
}
