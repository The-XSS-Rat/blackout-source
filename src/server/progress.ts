// Progress for Rat Pack, the member hub (me.thexssrat.com), server to server:
//   GET /api/internal/progress?sub=<Keycloak id>   Authorization: Bearer $BLACKOUT_PROGRESS_TOKEN
// The hub asks,
// Blackout answers with what its own server recorded. Nothing here comes from the browser's word, and nothing about other players,
// callsigns or game contents is in the answer. Off (503) until the token is set.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import type { Config } from './config.ts';
import { HttpError, sendJson } from './http.ts';
import type { Router } from './http.ts';
import { uidOf } from './accounts.ts';
import { RateLimiter } from './rateLimit.ts';
import { settleLessons } from './tutorial.ts';
import type { TutorialContent } from '../content/tutorial.ts';

/** The hub is one caller for every member, so the budget is for the whole feed. */
const FEED_RATE = { limit: 600, windowMs: 60_000, maxKeys: 1 } as const;
const MAX_GAMES = 100;
const SUB = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();
const sameToken = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

export interface CompletedActivity { id: string; title: string; completed_at: string }
export interface ProgressAnswer {
  completed: CompletedActivity[];
  unfinished: Array<{ id: string; title: string; last_active_at: null; started_at: string; url: string }>;
  totals: { lessons_done: number; lessons: number; games_finished: number; games_won: number; quiz_correct: number };
}

/** null when nobody with this account has ever signed in here. */
export async function progressOf(pool: Pool, uid: string, tutorial: TutorialContent, publicOrigin: string): Promise<ProgressAnswer | null> {
  if ((await pool.query('SELECT 1 FROM accounts WHERE uid = $1', [uid])).rowCount === 0) return null;
  await settleLessons(pool, uid);
  const rows = (await pool.query<{ lesson: number; verified: boolean; done_at: Date | null; started_at: Date; game_id: string | null; status: string | null }>(
    `SELECT p.lesson, p.verified, p.done_at, p.started_at, p.game_id, g.status
       FROM tutorial_progress p LEFT JOIN games g ON g.id = p.game_id WHERE p.uid = $1 ORDER BY p.lesson`, [uid])).rows;
  const title = new Map(tutorial.lessons.map((l) => [l.id, l.title]));
  const known = rows.filter((r) => title.has(r.lesson));
  const done = known.filter((r) => r.verified && r.done_at);
  // The points ledger holds one 'finish' per game and side, written with the game's end (collections.ts): at least half the turns played.
  const games = (await pool.query<{ game_id: string; pool: string; won: boolean; created_at: Date }>(
    `SELECT f.game_id, f.pool, f.created_at,
            EXISTS (SELECT 1 FROM points_ledger w WHERE w.uid = f.uid AND w.pool = f.pool AND w.game_id = f.game_id AND w.reason = 'win') AS won
       FROM points_ledger f WHERE f.uid = $1 AND f.reason = 'finish' AND f.game_id IS NOT NULL ORDER BY f.id DESC LIMIT $2`, [uid, MAX_GAMES])).rows;
  const totals = (await pool.query<{ finished: number; won: number; quiz: number }>(
    `SELECT count(*) FILTER (WHERE f.reason = 'finish')::int AS finished, count(*) FILTER (WHERE f.reason = 'quiz')::int AS quiz,
            count(*) FILTER (WHERE f.reason = 'finish' AND EXISTS (SELECT 1 FROM points_ledger w
              WHERE w.uid = f.uid AND w.pool = f.pool AND w.game_id = f.game_id AND w.reason = 'win'))::int AS won
       FROM points_ledger f WHERE f.uid = $1 AND f.game_id IS NOT NULL`, [uid])).rows[0]!;
  return {
    completed: [
      ...done.map((r) => ({ id: `blackout:lesson:${r.lesson}`, title: `Lesson ${r.lesson}: ${title.get(r.lesson)!}`, completed_at: r.done_at!.toISOString() })),
      ...games.map((g) => ({
        id: `blackout:game:${g.game_id}`,
        title: `${g.won ? 'Won' : 'Finished'} a game as ${g.pool === 'gm' ? 'Game Master' : 'a player'}`,
        completed_at: g.created_at.toISOString(),
      })),
    ],
    // At most one lesson game is open at a time (tutorial.ts), so this list never passes the hub's limit of five.
    unfinished: known.filter((r) => !r.verified && r.game_id && r.status !== null && r.status !== 'ended').map((r) => ({
      id: `blackout:lesson:${r.lesson}`, title: `Lesson ${r.lesson}: ${title.get(r.lesson)!}`,
      last_active_at: null, started_at: r.started_at.toISOString(), url: `${publicOrigin}/play/${r.game_id}`,
    })),
    totals: { lessons_done: done.length, lessons: tutorial.lessons.length, games_finished: totals.finished, games_won: totals.won, quiz_correct: totals.quiz },
  };
}

export function registerProgress(router: Router, cfg: Config, pool: Pool, tutorial: TutorialContent): void {
  const limiter = new RateLimiter(FEED_RATE);
  router.get('/api/internal/progress', async (req, res) => {
    if (!cfg.progressToken) throw new HttpError(503, 'not_configured');
    const given = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!sameToken(given, cfg.progressToken)) throw new HttpError(401, 'unauthorized');
    if (!limiter.hit('hub')) { res.setHeader('retry-after', '60'); throw new HttpError(429, 'rate_limited'); }
    const sub = req.query?.get('sub') ?? '';
    if (!SUB.test(sub)) throw new HttpError(400, 'bad_sub');
    const answer = await progressOf(pool, uidOf(sub), tutorial, cfg.publicOrigin);
    if (!answer) throw new HttpError(404, 'not_found');
    sendJson(res, 200, answer);
  });
}
