// Turn, GM and stale-game timers (A §6.1-§6.4), at one replica. Claims use SKIP LOCKED so more replicas work later.
// A claimed row is acted on in a second transaction that locks the game row first (the lock order of A §3.1).
import type { Pool, PoolClient } from 'pg';
import { tx } from './db.ts';
import { applyAndSave } from './actions.ts';
import { lockGame } from './games.ts';
import type { GamesDeps } from './games.ts';
import { notify } from './hub.ts';
import { botGmTurn, botPlayerTurn, botStep, claudeBusy, gmIsBot, readSettings, startClaudeJob } from './bots.ts';
import type { ClaudeJob } from './bots.ts';
import type { Action, Actor } from '../rules/actions.ts';

const LEASE_SECONDS = 90;
const BATCH = 10;
const MISSED_GM_ALERT = 2;
const MAX_BATCHES = 20;

interface Claimed { game_id: string; kind: 'turn' | 'gm' | 'stale' | 'bot'; turn_key: string | null }

/** Games on an old card set are left to oldGames.ts: nothing here could load them.
 *  Claim due rows (a lease keeps a second tick away) and commit, then act on each row in its own transaction. Returns how many actions were applied. */
export async function tick(pool: Pool, deps: GamesDeps, now: Date = new Date()): Promise<number> {
  let applied = 0;
  for (let b = 0; b < MAX_BATCHES; b++) {
    const claimed = (await pool.query<Claimed>(
      `UPDATE deadlines SET claimed_until = $1::timestamptz + make_interval(secs => $2)
        WHERE (game_id, kind) IN (
          SELECT game_id, kind FROM deadlines
           WHERE due_at <= $1 AND (claimed_until IS NULL OR claimed_until < $1)
             AND EXISTS (SELECT 1 FROM games g WHERE g.id = game_id AND g.content_hash = $4)
           ORDER BY due_at LIMIT $3 FOR UPDATE SKIP LOCKED)
        RETURNING game_id, kind, turn_key`, [now, LEASE_SECONDS, BATCH, deps.contentHash])).rows;
    // RETURNING promises no order. A game whose 14 days are up is ended first, not given one more skipped turn.
    claimed.sort((x, y) => Number(y.kind === 'stale') - Number(x.kind === 'stale'));
    for (const row of claimed) {
      try {
        const r = await act(pool, deps, row, now);
        if (r === true || (typeof r === 'object' && r.changed)) { applied++; notify(row.game_id); }
        if (typeof r === 'object' && r.job) startClaudeJob(pool, deps, r.job); // after the commit: the job locks the game again
      } catch (e) {
        // The lease stays, so the row is retried after it lapses. Error class only: messages can carry values.
        console.error(`scheduler ${row.kind} ${e instanceof Error ? e.constructor.name : typeof e}`);
      }
    }
    if (claimed.length < BATCH) break;
  }
  return applied;
}

/** A human GM let a turn run out. Counts the run of consecutive rotations; at 2 the admins are told once (an audit row and the flag in the admin game list). */
async function recordMissedGm(c: PoolClient, gameId: string, gmUid: string, rotation: number): Promise<void> {
  const r = (await c.query<{ gm_missed: number; notified: boolean }>(
    `UPDATE games SET gm_timeouts = gm_timeouts + 1,
            gm_missed = CASE WHEN gm_missed_rot = $2 - 1 THEN gm_missed + 1 ELSE 1 END, gm_missed_rot = $2
      WHERE id = $1 RETURNING gm_missed, (gm_missed_notified_at IS NOT NULL) AS notified`, [gameId, rotation])).rows[0]!;
  if (r.gm_missed >= MISSED_GM_ALERT && !r.notified) {
    await c.query('UPDATE games SET gm_missed_notified_at = now() WHERE id = $1', [gameId]);
    await c.query(`INSERT INTO audit_log (actor, action, subject_type, subject_id, detail) VALUES ('system', 'game.gm.missed', 'game', $1, $2)`,
      [gameId, JSON.stringify({ gm: gmUid, missed: r.gm_missed })]);
  }
}

async function act(pool: Pool, deps: GamesDeps, row: Claimed, now: Date): Promise<boolean | { changed: boolean; job: ClaudeJob | null }> {
  return tx(pool, async (c) => {
    const g = await lockGame(c, row.game_id, deps);
    const cur = (await c.query<{ turn_key: string | null; due: boolean }>(
      'SELECT turn_key, due_at <= $3 AS due FROM deadlines WHERE game_id = $1 AND kind = $2', [row.game_id, row.kind, now])).rows[0];
    // Gone, replaced by a newer turn's row, or pushed out again (stale): the claim is out of date, nothing to do.
    if (!cur || cur.turn_key !== row.turn_key || !cur.due) return false;
    const s = g.state;
    const drop = async () => { await c.query('DELETE FROM deadlines WHERE game_id = $1 AND kind = $2', [row.game_id, row.kind]); return false; };
    if (row.kind === 'bot') {
      if (claudeBusy(row.game_id)) { // Claude is still thinking for this game: look again shortly
        await c.query(`UPDATE deadlines SET due_at = now() + interval '2 seconds', claimed_until = NULL WHERE game_id = $1 AND kind = 'bot'`, [row.game_id]);
        return false;
      }
      await c.query(`DELETE FROM deadlines WHERE game_id = $1 AND kind = 'bot'`, [row.game_id]); // a step that leaves more bot work sets a new row
      return botStep(c, g, deps);
    }
    if (row.kind === 'stale') {
      if (s.phase === 'ended' || s.phase === 'lobby') return drop();
      await applyAndSave(c, g, { kind: 'admin' }, { t: 'endGame' }, deps);
      return true;
    }
    // Review Focus 3: the expiry applies only if the game is still in the very turn the row was set for.
    const want = row.kind === 'turn' ? 'player_turn' : 'gm_turn';
    if (s.phase !== want || `${s.rotation}:${s.phase}:${s.turnIndex}` !== row.turn_key) return drop();
    // Autopilot and the late GM: the bot plays the expired turn instead of it being skipped.
    const settings = readSettings(g.settings);
    if (row.kind === 'turn' && settings.autopilot) {
      g.noAward = true; // a bot played this turn for the person: no points
      await botPlayerTurn(c, g, s.turnOrder[s.turnIndex]!, settings.botSkill, deps);
      return true;
    }
    if (row.kind === 'gm' && (settings.gmMode !== 'manual' || await gmIsBot(c, g.id))) {
      g.noAward = true;
      await botGmTurn(c, g, settings.botSkill, deps);
      return true;
    }
    const system: Actor = { kind: 'system' };
    const action: Action = row.kind === 'turn' ? { t: 'timeout' } : { t: 'gmTimeout' };
    const rotation = s.rotation;
    await applyAndSave(c, g, system, action, deps);
    if (row.kind === 'turn') await c.query('UPDATE games SET player_timeouts = player_timeouts + 1 WHERE id = $1', [g.id]);
    else await recordMissedGm(c, g.id, g.gm_uid, rotation);
    return true;
  });
}

/** Runs a tick every `everyMs` (1 s: bots act a few seconds after their turn starts). Ticks never overlap. Returns a stop function. */
export function startScheduler(pool: Pool, deps: GamesDeps, everyMs = 1000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    tick(pool, deps).catch(() => { /* a tick's own errors are logged inside */ }).finally(() => { busy = false; });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
