// Computer players and the computer Game Master. A bot acts through the same engine path as a person
// (applyAndSave), from its own viewFor() only (src/rules/bots.ts), so it can never use hidden information.
// Bots act from the scheduler: a 'bot' deadline row is due a few seconds after a bot has something to do,
// so people at the table can follow what it did.
import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { applyAndSave } from './actions.ts';
import { answerQuiz, chooseMoves, reserveCall, resolveKey, settleCall } from './claude.ts';
import type { Usage } from './claude.ts';
import { tx } from './db.ts';
import { playerLessons } from './lessons.ts';
import { lockGame } from './games.ts';
import { notify, pushChat } from './hub.ts';
import { chooseQuestion } from './quiz.ts';
import { describeTable, gmMoves, playerMoves } from '../rules/moves.ts';
import type { Move } from '../rules/moves.ts';
import type { GameRow, GamesDeps } from './games.ts';
import { gmBot, playerBot, tradeResponses } from '../rules/bots.ts';
import type { BotSkill } from '../rules/bots.ts';
import type { Action, Actor } from '../rules/actions.ts';
import { cryptoDice } from '../rules/dice.ts';
import type { GameState } from '../rules/state.ts';

export type GmMode = 'manual' | 'auto' | 'late';
export interface Settings {
  /** manual: the GM plays; auto: the bot plays every GM turn; late: the bot plays a GM turn whose timer ran out. */
  gmMode: GmMode;
  botSkill: BotSkill;
  /** A person whose turn timer runs out has the bot play that turn instead of being skipped. */
  autopilot: boolean;
  /** The quiz before each player turn (off: turns begin at once, without the bonus card). */
  quiz: boolean;
  /** Seconds a bot waits before it acts. */
  botDelay: number;
  /** Claude (the Anthropic API, with the key an admin saved) plays the bot GM / the bot players instead of the built-in bot. */
  claudeGm: boolean;
  claudePlayers: boolean;
  /** Design §19.4: the GM seat plays the GM hero's starter deck, whatever deck the GM owns. Default on for open games (set at creation). */
  gmStarter: boolean;
  /** Async game: people who turned on e-mail alerts get one when their turn starts, and the GM (the creator when a bot is GM)
   *  when the lobby is full. Off by default: a live game at the table needs no e-mail. */
  async: boolean;
}

export const DEFAULT_SETTINGS: Settings = { gmMode: 'manual', botSkill: 'normal', autopilot: false, quiz: true, botDelay: 2, claudeGm: false, claudePlayers: false, gmStarter: false, async: false };
export const SKILLS: readonly BotSkill[] = ['easy', 'normal', 'hard'];
export const GM_MODES: readonly GmMode[] = ['manual', 'auto', 'late'];

export function readSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Settings>;
  return {
    gmMode: GM_MODES.includes(r.gmMode as GmMode) ? r.gmMode! : DEFAULT_SETTINGS.gmMode,
    botSkill: SKILLS.includes(r.botSkill as BotSkill) ? r.botSkill! : DEFAULT_SETTINGS.botSkill,
    autopilot: typeof r.autopilot === 'boolean' ? r.autopilot : DEFAULT_SETTINGS.autopilot,
    quiz: typeof r.quiz === 'boolean' ? r.quiz : DEFAULT_SETTINGS.quiz,
    claudeGm: r.claudeGm === true,
    claudePlayers: r.claudePlayers === true,
    gmStarter: r.gmStarter === true,
    async: r.async === true,
    botDelay: typeof r.botDelay === 'number' && Number.isInteger(r.botDelay) && r.botDelay >= 0 && r.botDelay <= 30 ? r.botDelay : DEFAULT_SETTINGS.botDelay,
  };
}

/** Validates a partial settings body; unknown keys or bad values throw 'bad_body' (the caller maps it to 400). */
export function mergeSettings(cur: Settings, b: Record<string, unknown>): Settings {
  const next = { ...cur };
  for (const [k, v] of Object.entries(b)) {
    if (k === 'gmMode' && GM_MODES.includes(v as GmMode)) next.gmMode = v as GmMode;
    else if (k === 'botSkill' && SKILLS.includes(v as BotSkill)) next.botSkill = v as BotSkill;
    else if ((k === 'autopilot' || k === 'quiz' || k === 'claudeGm' || k === 'claudePlayers' || k === 'gmStarter' || k === 'async') && typeof v === 'boolean') next[k] = v;
    else if (k === 'botDelay' && typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 30) next.botDelay = v;
    else if (k !== 'turnMinutes') throw new Error('bad_body');
  }
  return next;
}

const BOT_NAMES = ['Cipher', 'Glitch', 'Rook', 'Vex', 'Nyx', 'Byte', 'Echo', 'Hexa', 'Kilo', 'Pixel', 'Rune', 'Sable', 'Tango', 'Volt', 'Wisp', 'Zero'];

/** A new bot account: uid 'bot-<hex>' (never a sign-in subject, whose uids are sha256 hex) and a free callsign. */
export async function createBotAccount(c: PoolClient, prefer?: string): Promise<string> {
  const uid = `bot-${randomBytes(12).toString('hex')}`;
  for (let i = 0; i < 40; i++) {
    const base = prefer ?? BOT_NAMES[randomBytes(1)[0]! % BOT_NAMES.length]!;
    const plain = prefer ? i === 0 : i < 4;
    const name = plain ? base : `${base}${randomBytes(1)[0]! % 90 + 10}`;
    await c.query('SAVEPOINT bot_name');
    try {
      await c.query('INSERT INTO accounts (uid, callsign, roles, bot) VALUES ($1, $2, $3, true)', [uid, name, []]);
      await c.query('RELEASE SAVEPOINT bot_name');
      return uid;
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT bot_name');
      if ((e as { code?: string }).code !== '23505') throw e;
    }
  }
  throw new Error('no_bot_name');
}

async function botSeats(c: PoolClient, gameId: string): Promise<Set<number>> {
  const r = await c.query<{ seat: number }>('SELECT seat FROM seats WHERE game_id = $1 AND bot', [gameId]);
  return new Set(r.rows.map((x) => x.seat));
}

async function gmIsBot(c: PoolClient, gameId: string): Promise<boolean> {
  const r = await c.query<{ bot: boolean }>('SELECT a.bot FROM games g JOIN accounts a ON a.uid = g.gm_uid WHERE g.id = $1', [gameId]);
  return r.rows[0]?.bot ?? false;
}

async function loadSettings(c: PoolClient, gameId: string): Promise<Settings> {
  const r = await c.query<{ settings: unknown }>('SELECT settings FROM games WHERE id = $1', [gameId]);
  return readSettings(r.rows[0]?.settings);
}

/** What a bot would do now, if anything: a bot seat on turn, a bot or auto GM on its turn, or a trade offered to a bot. */
async function botHasWork(c: PoolClient, gameId: string, s: GameState, settings: Settings): Promise<boolean> {
  if (s.phase !== 'player_turn' && s.phase !== 'gm_turn') return false;
  const bots = await botSeats(c, gameId);
  if (s.trades.some((t) => bots.has(t.to))) return true;
  if (s.phase === 'player_turn') return bots.has(s.turnOrder[s.turnIndex]!);
  return settings.gmMode === 'auto' || await gmIsBot(c, gameId);
}

/** Keeps the 'bot' deadline in step with the state: due after the bot delay when a bot has work, gone otherwise. Called from setDeadlines. */
export async function scheduleBots(c: PoolClient, gameId: string, s: GameState): Promise<void> {
  const settings = await loadSettings(c, gameId);
  if (!await botHasWork(c, gameId, s, settings)) {
    await c.query(`DELETE FROM deadlines WHERE game_id = $1 AND kind = 'bot'`, [gameId]);
    return;
  }
  await c.query(
    `INSERT INTO deadlines (game_id, kind, turn_key, due_at) VALUES ($1, 'bot', NULL, now() + make_interval(secs => $2))
     ON CONFLICT (game_id, kind) DO UPDATE SET due_at = EXCLUDED.due_at, claimed_until = NULL`, [gameId, settings.botDelay]);
}

/** Applies a bot's planned actions one by one; returns false at the first one the engine refuses. */
async function play(c: PoolClient, g: GameRow, actor: Actor, plan: Action[], deps: GamesDeps): Promise<boolean> {
  for (const a of plan) {
    // The engine works in place and a refused action can leave the state half changed: keep a copy to fall back on.
    const before = structuredClone(g.state);
    try {
      g.state = await applyAndSave(c, g, actor, a, deps);
    } catch (e) {
      g.state = before;
      if ((e as { status?: number }).status === 422) return false;
      throw e;
    }
  }
  return true;
}

/** Plays a whole player turn for `seat` with the player bot (for a bot seat, or autopilot for a late person). */
export async function botPlayerTurn(c: PoolClient, g: GameRow, seat: number, skill: BotSkill, deps: GamesDeps, beginOnly = false): Promise<void> {
  const dice = cryptoDice();
  const actor: Actor = { kind: 'player', seat };
  const onTurn = () => g.state.phase === 'player_turn' && g.state.turnOrder[g.state.turnIndex] === seat;
  for (let i = 0; i < 12 && onTurn(); i++) {
    const plan = playerBot(g.state, seat, deps.content, dice, skill);
    if (plan.length === 0) break;
    const ok = await play(c, g, actor, plan, deps);
    if (beginOnly && plan[0]!.t === 'beginTurn') return;
    if (!ok) break;
  }
  if (!onTurn()) return;
  // The plan stalled (should not happen): release down to the limit and end, else let the turn time out.
  const me = g.state.seats[seat]!;
  const over = me.hand.length - deps.content.balance.handLimit;
  if (over > 0) await play(c, g, actor, [{ t: 'release', iids: me.hand.slice(0, over).map((x) => x.iid) }], deps);
  if (!await play(c, g, actor, [{ t: 'endTurn' }], deps)) await play(c, g, { kind: 'system' }, [{ t: 'timeout' }], deps);
}

/** Plays a whole GM turn with the GM bot. */
export async function botGmTurn(c: PoolClient, g: GameRow, skill: BotSkill, deps: GamesDeps): Promise<void> {
  const dice = cryptoDice();
  const actor: Actor = { kind: 'gm' };
  for (let i = 0; i < 12 && g.state.phase === 'gm_turn'; i++) {
    const plan = gmBot(g.state, deps.content, dice, skill);
    if (plan.length === 0 || !await play(c, g, actor, plan, deps)) break;
  }
  if (g.state.phase !== 'gm_turn') return;
  const over = g.state.gm.hand.length - deps.content.balance.gmHandLimit;
  if (over > 0) await play(c, g, actor, [{ t: 'gmRelease', iids: g.state.gm.hand.slice(0, over).map((x) => x.iid) }], deps);
  if (!await play(c, g, actor, [{ t: 'gmEndTurn' }], deps)) await play(c, g, { kind: 'system' }, [{ t: 'gmTimeout' }], deps);
}

/** Work for Claude, prepared under the game lock and finished after the call (see runClaudeJob). */
export interface ClaudeJob {
  gameId: string;
  /** The state's nextSeq when the job was prepared: if anything happens meanwhile, the answer is stale and dropped. */
  seq: number;
  apiKey: string;
  who: { kind: 'player'; seat: number } | { kind: 'gm' };
  skill: BotSkill;
  quiz?: { text: string; options: string[]; answer: number };
  table?: string;
  moves?: Move[];
  /** Players only: lessons people learned from their mistakes, for the system prompt. */
  lessons?: string;
}

/** One bot step on a locked game (the scheduler's 'bot' row): answer trades offered to bots, then play the bot on turn.
 *  A bot player's turn is two steps (begin, then the rest) so the table sees it draw before it plays.
 *  When Claude plays that bot, the step returns a job instead: the caller runs it outside the transaction. */
export async function botStep(c: PoolClient, g: GameRow, deps: GamesDeps): Promise<{ changed: boolean; job: ClaudeJob | null }> {
  g.noAward = true; // everything here is a bot acting (bot seats, or an auto GM for a person): no points
  const settings = readSettings((await c.query<{ settings: unknown }>('SELECT settings FROM games WHERE id = $1', [g.id])).rows[0]?.settings);
  const bots = await botSeats(c, g.id);
  const before = g.state.nextSeq;
  for (const seat of bots) {
    if (!g.state.trades.some((t) => t.to === seat)) continue;
    for (const a of tradeResponses(g.state, seat, deps.content)) await play(c, g, { kind: 'player', seat }, [a], deps);
  }
  const changed = (): boolean => g.state.nextSeq !== before;
  const s = g.state;
  const claudeFor = async (on: boolean): Promise<string | null> => (on ? resolveKey(c, deps.claude) : null);
  if (s.phase === 'player_turn') {
    const seat = s.turnOrder[s.turnIndex]!;
    if (!bots.has(seat)) return { changed: changed(), job: null };
    const apiKey = await claudeFor(settings.claudePlayers);
    if (apiKey) {
      const base = { gameId: g.id, seq: s.nextSeq, apiKey, who: { kind: 'player' as const, seat }, skill: settings.botSkill };
      if (!s.seats[seat]!.began) {
        const q = settings.quiz ? chooseQuestion(deps.quiz, deps.content, s, seat, s.config.difficulty, new Set()) : undefined;
        if (q) return { changed: changed(), job: { ...base, quiz: { text: q.text, options: [...q.options], answer: q.answer } } };
        await play(c, g, { kind: 'player', seat }, [{ t: 'beginTurn', quizCorrect: false }], deps);
        return { changed: true, job: null };
      }
      const moves = playerMoves(s, seat, deps.content);
      if (moves.length > 0) return { changed: changed(), job: { ...base, table: describeTable(s, { kind: 'player', seat }, deps.content), moves, lessons: await playerLessons(c) } };
      await finishPlayer(c, g, seat, deps);
      return { changed: true, job: null };
    }
    await botPlayerTurn(c, g, seat, settings.botSkill, deps, !s.seats[seat]!.began);
  } else if (s.phase === 'gm_turn' && (settings.gmMode === 'auto' || await gmIsBot(c, g.id))) {
    const apiKey = await claudeFor(settings.claudeGm);
    const moves = apiKey ? gmMoves(s, deps.content) : [];
    if (apiKey && moves.length > 0) {
      return { changed: changed(), job: { gameId: g.id, seq: s.nextSeq, apiKey, who: { kind: 'gm' }, skill: settings.botSkill, table: describeTable(s, { kind: 'gm' }, deps.content), moves } };
    }
    await botGmTurn(c, g, settings.botSkill, deps);
  }
  return { changed: changed(), job: null };
}

/** Releases down to the hand limit and ends the player's turn (after Claude's moves, or when there is nothing to choose). */
async function finishPlayer(c: PoolClient, g: GameRow, seat: number, deps: GamesDeps): Promise<void> {
  const actor: Actor = { kind: 'player', seat };
  const me = g.state.seats[seat]!;
  const over = me.hand.length - deps.content.balance.handLimit;
  if (over > 0) await play(c, g, actor, [{ t: 'release', iids: me.hand.slice(0, over).map((x) => x.iid) }], deps);
  if (!await play(c, g, actor, [{ t: 'endTurn' }], deps)) await play(c, g, { kind: 'system' }, [{ t: 'timeout' }], deps);
}

async function finishGm(c: PoolClient, g: GameRow, deps: GamesDeps): Promise<void> {
  const actor: Actor = { kind: 'gm' };
  const over = g.state.gm.hand.length - deps.content.balance.gmHandLimit;
  if (over > 0) await play(c, g, actor, [{ t: 'gmRelease', iids: g.state.gm.hand.slice(0, over).map((x) => x.iid) }], deps);
  if (!await play(c, g, actor, [{ t: 'gmEndTurn' }], deps)) await play(c, g, { kind: 'system' }, [{ t: 'gmTimeout' }], deps);
}

/** A bot's line in the public chat, only from a bot account (a person's GM in auto mode never speaks through Claude). */
async function botSays(c: PoolClient, g: GameRow, who: ClaudeJob['who'], body: string): Promise<void> {
  if (!body) return;
  const r = who.kind === 'gm'
    ? await c.query<{ uid: string; callsign: string }>('SELECT a.uid, a.callsign FROM games g JOIN accounts a ON a.uid = g.gm_uid WHERE g.id = $1 AND a.bot', [g.id])
    : await c.query<{ uid: string; callsign: string }>('SELECT a.uid, a.callsign FROM seats s JOIN accounts a ON a.uid = s.uid WHERE s.game_id = $1 AND s.seat = $2 AND a.bot', [g.id, who.seat]);
  const row = r.rows[0];
  if (!row) return;
  const at = (await c.query<{ created_at: Date }>('INSERT INTO chat (game_id, uid, body) VALUES ($1, $2, $3) RETURNING created_at', [g.id, row.uid, body])).rows[0]!.created_at;
  pushChat(g.id, { callsign: row.callsign, body, at: at.toISOString() });
}

/** Games with a Claude call in flight: the scheduler leaves their bot rows alone until it is done. */
const inflight = new Map<string, Promise<void>>();
export const claudeBusy = (gameId: string): boolean => inflight.has(gameId);
/** Waits for every Claude call in flight (tests, shutdown). */
export async function drainClaude(): Promise<void> {
  while (inflight.size > 0) await Promise.all([...inflight.values()]);
}

/** Starts a job in the background; the scheduler does not wait for it. */
export function startClaudeJob(pool: Pool, deps: GamesDeps, job: ClaudeJob): void {
  if (inflight.has(job.gameId)) return;
  const p = runClaudeJob(pool, deps, job)
    .catch((e) => { console.error(`claude job ${e instanceof Error ? e.constructor.name : typeof e}`); })
    .finally(() => { inflight.delete(job.gameId); });
  inflight.set(job.gameId, p);
}

/** Asks Claude (no lock held), then applies the answer if the game has not moved on. A failed call falls back to the built-in bot. */
export async function runClaudeJob(pool: Pool, deps: GamesDeps, job: ClaudeJob): Promise<void> {
  let choice: number | null = null;
  let picked: { moves: Move[]; say: string } | null = null;
  // Both caps are checked (and one call's cost reserved) before Claude is asked. A cap hit means the built-in bot
  // plays (choice and picked stay null) and no call is made; the hit is kept for the admin panel.
  const slot = await reserveCall(pool, job.gameId).catch((e) => { console.error(`claude budget ${e instanceof Error ? e.constructor.name : typeof e}`); return null; });
  if (slot?.ok) {
    let used: Usage | null = null;
    try {
      const client = deps.claude!.makeClient(job.apiKey);
      const meter = (u: Usage): void => { used = u; };
      if (job.quiz) choice = (await answerQuiz(client, job.quiz.text, job.quiz.options, meter)).choice;
      else picked = await chooseMoves(client, job.table!, job.moves!, meter, job.lessons);
    } catch (e) {
      // Error class only: an API error message can echo request details.
      console.error(`claude call ${e instanceof Error ? e.constructor.name : typeof e}`);
    }
    await settleCall(pool, slot.id, used).catch(() => { /* the reservation stays counted: errs on the safe side */ });
  }
  await tx(pool, async (c) => {
    const g = await lockGame(c, job.gameId, deps);
    g.noAward = true;
    if (g.state.nextSeq !== job.seq) { await scheduleBots(c, g.id, g.state); return; } // someone acted meanwhile: think again
    if (job.who.kind === 'player') {
      const seat = job.who.seat;
      if (job.quiz) {
        if (choice === null) await botPlayerTurn(c, g, seat, job.skill, deps, true);
        else await play(c, g, { kind: 'player', seat }, [{ t: 'beginTurn', quizCorrect: choice === job.quiz.answer }], deps);
        return;
      }
      if (!picked) { await botPlayerTurn(c, g, seat, job.skill, deps); return; }
      for (const m of picked.moves) await play(c, g, { kind: 'player', seat }, [m.action], deps);
      await botSays(c, g, job.who, picked.say);
      await finishPlayer(c, g, seat, deps);
    } else {
      if (!picked) { await botGmTurn(c, g, job.skill, deps); return; }
      for (const m of picked.moves) await play(c, g, { kind: 'gm' }, [m.action], deps);
      await botSays(c, g, job.who, picked.say);
      await finishGm(c, g, deps);
    }
  });
  notify(job.gameId);
}

export { botSeats, gmIsBot, loadSettings };
