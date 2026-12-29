// Which viewer an account is in a game, and the only way a state leaves the server for a client (A §3.5).
import type { Pool, PoolClient } from 'pg';
import { viewFor } from '../rules/views.ts';
import type { GameView, Viewer } from '../rules/views.ts';
import type { GameState } from '../rules/state.ts';
import { readSettings } from './bots.ts';

/** The GM account is always the GM viewer; a seated account is that player; anyone else has no view (callers answer 404). */
export async function viewerOf(c: PoolClient | Pool, gameId: string, gmUid: string, uid: string): Promise<Viewer | null> {
  if (gmUid === uid) return { kind: 'gm' };
  const r = await c.query<{ seat: number }>('SELECT seat FROM seats WHERE game_id = $1 AND uid = $2', [gameId, uid]);
  const seat = r.rows[0]?.seat;
  return seat === undefined ? null : { kind: 'player', seat };
}

/** The view sent in an action response: the viewer's own view, with an empty event list (events travel over the socket). */
export function responseView(state: GameState, viewer: Viewer): GameView {
  return viewFor({ ...state, events: [] }, viewer);
}

/** The stored state with its whole raw event log loaded (for the hub's full load). Never send the result itself. */
export async function loadFullState(c: PoolClient | Pool, gameId: string): Promise<GameState | null> {
  const s = await c.query<{ state: GameState }>('SELECT state FROM game_state WHERE game_id = $1', [gameId]);
  const state = s.rows[0]?.state;
  if (!state) return null;
  const e = await c.query<{ event: GameState['events'][number] }>('SELECT event FROM game_events WHERE game_id = $1 ORDER BY pos', [gameId]);
  return { ...state, events: e.rows.map((r) => r.event) };
}

export interface TableNames {
  seatNames: Record<number, string>; gmName: string;
  /** Seats played by a bot, whether the GM is a bot, and which seat (if any) created the game and runs the table. All public. */
  bots: number[]; gmBot: boolean; hostSeat: number | null;
  table: { type: string; maxSeats: number; turnMinutes: number; gmMode: string; botSkill: string; autopilot: boolean; quiz: boolean; botDelay: number; claudeGm: boolean; claudePlayers: boolean; gmStarter: boolean };
}

/** Callsigns are public at the table: seat number to callsign, and the GM's, plus the table settings. Never includes a uid. */
export async function tableNames(c: PoolClient | Pool, gameId: string): Promise<TableNames> {
  const seats = await c.query<{ seat: number; callsign: string | null; bot: boolean; host: boolean }>(
    `SELECT s.seat, a.callsign, s.bot, (s.uid = g.created_by) AS host FROM seats s JOIN accounts a ON a.uid = s.uid JOIN games g ON g.id = s.game_id
      WHERE s.game_id = $1 ORDER BY s.seat`, [gameId]);
  const gm = await c.query<{ callsign: string | null; bot: boolean | null; type: string; max_seats: number; minutes: number; settings: unknown }>(
    `SELECT a.callsign, a.bot, g.type, g.max_seats, coalesce(g.turn_minutes, g.turn_hours * 60) AS minutes, g.settings
       FROM games g LEFT JOIN accounts a ON a.uid = g.gm_uid WHERE g.id = $1`, [gameId]);
  const seatNames: Record<number, string> = {};
  for (const r of seats.rows) seatNames[r.seat] = r.callsign ?? 'unknown';
  const row = gm.rows[0];
  const st = readSettings(row?.settings);
  return {
    seatNames, gmName: row?.callsign ?? 'unknown',
    bots: seats.rows.filter((r) => r.bot).map((r) => r.seat), gmBot: row?.bot === true,
    hostSeat: seats.rows.find((r) => r.host)?.seat ?? null,
    table: { type: row?.type ?? 'open', maxSeats: row?.max_seats ?? 0, turnMinutes: row?.minutes ?? 0, ...st },
  };
}
