// Ends games that began on another card set. The server refuses to load them (409 content_changed: a live game is never migrated to
// new cards), so without this nobody could play, skip or close them, and their timers would fail for ever.
import type { Pool } from 'pg';
import { tx } from './db.ts';
import { applyAndSave } from './actions.ts';
import { lockGame } from './games.ts';
import type { GamesDeps } from './games.ts';
import { notify } from './hub.ts';

/** Content only changes with a release, so once per start is enough. The wait leaves time to roll back a bad release before any game ends. */
const GRACE_MS = 10 * 60_000;

/** Ends every unfinished game and lobby of another card set, without a winner. Returns how many. */
export async function endOldGames(pool: Pool, deps: GamesDeps): Promise<number> {
  const ids = (await pool.query<{ id: string }>(`SELECT id FROM games WHERE status <> 'ended' AND content_hash <> $1 ORDER BY created_at`, [deps.contentHash])).rows;
  let ended = 0;
  for (const { id } of ids) {
    try {
      const done = await tx(pool, async (c) => {
        const g = await lockGame(c, id, deps, true);
        if (g.status === 'ended') return false; // an admin was first
        await applyAndSave(c, g, { kind: 'admin' }, { t: 'endGame', reason: 'cards_changed' }, deps);
        await c.query('DELETE FROM deadlines WHERE game_id = $1', [id]);
        return true;
      });
      if (done) { ended++; notify(id); }
    } catch (e) {
      // One bad row never stops the rest. Error class only: messages can carry values.
      console.error(`old game ${e instanceof Error ? e.constructor.name : typeof e}`);
    }
  }
  if (ended > 0) console.log(`ended ${ended} game(s) of an old card set`);
  return ended;
}

/** Runs endOldGames once, `afterMs` from now. Returns a stop function. */
export function startOldGames(pool: Pool, deps: GamesDeps, afterMs = GRACE_MS): () => void {
  const timer = setTimeout(() => {
    endOldGames(pool, deps).catch((e: unknown) => console.error(`old games ${e instanceof Error ? e.constructor.name : typeof e}`));
  }, afterMs);
  timer.unref();
  return () => clearTimeout(timer);
}
