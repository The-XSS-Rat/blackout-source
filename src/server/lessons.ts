// Feeds the player brain (Claude playing bot players) with what people learned the hard way: the mistakes they made
// and the fixes they switched to (src/rules/lessons.ts). Rebuilt offline from ended games, with no Claude call:
// at boot and every few hours, or when an admin asks. Only aggregates are stored; uids live in memory during a rebuild.
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.ts';
import { tx } from './db.ts';
import { readJson, sendJson } from './http.ts';
import type { Router } from './http.ts';
import { requireCsrf, requireFreshRoles, requireRole, requireSession } from './auth/session.ts';
import { lessonsPrompt, mineLessons, recordsFromEvents } from '../rules/lessons.ts';
import type { Lesson, PlayerHistory } from '../rules/lessons.ts';
import type { GameEvent } from '../rules/events.ts';

const ADMIN = ['admin'] as const;
/** The most recent ended games a rebuild reads. */
export const MAX_GAMES = 500;
const EVERY_MS = 6 * 3600_000;
const CACHE_MS = 10 * 60_000;

type Db = Pick<Pool | PoolClient, 'query'>;

/** Reads ended games people played (bot seats and autopilot games left out), mines them and replaces the stored lessons. */
export async function rebuildLessons(pool: Pool): Promise<{ games: number; lessons: Lesson[] }> {
  const games = (await pool.query<{ id: string; winner: 'players' | 'gm' | null }>(
    `SELECT id, winner FROM (
       SELECT g.id, g.created_at, st.state->>'winner' AS winner
         FROM games g JOIN game_state st ON st.game_id = g.id
        WHERE g.status = 'ended'
          AND coalesce((g.settings->>'autopilot')::boolean, false) = false
          AND EXISTS (SELECT 1 FROM seats s WHERE s.game_id = g.id AND NOT s.bot)
        ORDER BY g.created_at DESC LIMIT $1) recent
     ORDER BY created_at, id`, [MAX_GAMES])).rows;
  const ids = games.map((g) => g.id);
  const seats = (await pool.query<{ game_id: string; seat: number; uid: string }>(
    'SELECT game_id, seat, uid FROM seats WHERE game_id = ANY($1::uuid[]) AND NOT bot', [ids])).rows;
  const events = (await pool.query<{ game_id: string; event: GameEvent }>(
    `SELECT game_id, event FROM game_events
      WHERE game_id = ANY($1::uuid[]) AND event->>'type' IN ('fixResolved', 'checkUsed', 'gmTurnEnded')
      ORDER BY game_id, pos`, [ids])).rows;

  const seatsOf = new Map<string, { seat: number; uid: string }[]>();
  for (const s of seats) (seatsOf.get(s.game_id) ?? seatsOf.set(s.game_id, []).get(s.game_id)!).push(s);
  const eventsOf = new Map<string, GameEvent[]>();
  for (const e of events) (eventsOf.get(e.game_id) ?? eventsOf.set(e.game_id, []).get(e.game_id)!).push(e.event);

  // Each person's history across games, oldest first. The uid is only the map key here, and never leaves this function.
  const byPerson = new Map<string, PlayerHistory>();
  for (const g of games) {
    const mine = seatsOf.get(g.id) ?? [];
    const recs = recordsFromEvents(eventsOf.get(g.id) ?? [], mine.map((s) => s.seat), g.winner);
    for (const s of mine) {
      const r = recs.get(s.seat)!;
      const h = byPerson.get(s.uid) ?? byPerson.set(s.uid, { fixes: [], games: [] }).get(s.uid)!;
      h.fixes.push(...r.fixes);
      h.games.push(r.game);
    }
  }
  const lessons = mineLessons([...byPerson.values()]);

  await tx(pool, async (c) => {
    await c.query('DELETE FROM brain_lessons');
    for (const l of lessons) {
      await c.query(
        `INSERT INTO brain_lessons (pattern, advice, mistake, measure, made_mistake, improvers, samples_before, samples_after, before, after, validated, line, games)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [l.pattern, l.advice, l.mistake, l.measure, l.madeMistake, l.improvers, l.samplesBefore, l.samplesAfter, l.before, l.after, l.validated, l.line, games.length]);
    }
  });
  cache = null;
  return { games: games.length, lessons };
}

let cache: { at: number; text: string } | null = null;
/** Tests: forget the cached block. */
export const forgetLessonsCache = (): void => { cache = null; };

/** The lessons block for the player brain's system prompt ('' until a lesson is validated). Cached for a few minutes. */
export async function playerLessons(db: Db, now = Date.now()): Promise<string> {
  if (cache && now - cache.at < CACHE_MS) return cache.text;
  const rows = (await db.query<{ validated: boolean; line: string }>(
    'SELECT validated, line FROM brain_lessons WHERE validated ORDER BY (after - before) DESC, pattern')).rows;
  cache = { at: now, text: lessonsPrompt(rows) };
  return cache.text;
}

/** Rebuilds at boot (after a short delay) and every few hours. Errors are logged by class only. Returns a stop function. */
export function startLessons(pool: Pool, everyMs = EVERY_MS, firstMs = 30_000): () => void {
  const run = (): void => { rebuildLessons(pool).catch((e) => console.error(`lessons ${e instanceof Error ? e.constructor.name : typeof e}`)); };
  const first = setTimeout(run, firstMs);
  const timer = setInterval(run, everyMs);
  first.unref();
  timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

interface Row {
  pattern: string; advice: string; mistake: string; measure: string; made_mistake: number; improvers: number;
  samples_before: number; samples_after: number; before: number; after: number; validated: boolean; games: number; updated_at: Date;
}

const toJson = (r: Row) => ({
  pattern: r.pattern, advice: r.advice, mistake: r.mistake, measure: r.measure, madeMistake: r.made_mistake, improvers: r.improvers,
  samplesBefore: r.samples_before, samplesAfter: r.samples_after, before: r.before, after: r.after, validated: r.validated,
});

/** Admins: what the player brain learned, and a rebuild now. */
export function registerLessons(router: Router, cfg: Config, pool: Pool): void {
  const list = async (): Promise<{ games: number; updatedAt: string | null; lessons: ReturnType<typeof toJson>[] }> => {
    const rows = (await pool.query<Row>('SELECT * FROM brain_lessons ORDER BY validated DESC, (after - before) DESC, pattern')).rows;
    return { games: rows[0]?.games ?? 0, updatedAt: rows[0]?.updated_at.toISOString() ?? null, lessons: rows.map(toJson) };
  };

  router.get('/api/admin/lessons', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, ADMIN);
    requireFreshRoles(s);
    sendJson(res, 200, await list());
  });

  router.post('/api/admin/lessons/rebuild', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireCsrf(req, s, cfg);
    requireRole(s, ADMIN);
    requireFreshRoles(s);
    await readJson(req, 256);
    await rebuildLessons(pool);
    sendJson(res, 200, await list());
  });
}
