// Games, invite links, joining, lobby and start (A §2.3, §5.2, §5.4, §5.5).
// Nothing here sends engine state to a client: every response is a small hand-built object.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.ts';
import { tx } from './db.ts';
import { HttpError, readJson, sendJson } from './http.ts';
import type { Req, Router } from './http.ts';
import { requireCsrf, requireFreshRoles, requireRole, requireSession, SIGN_IN } from './auth/session.ts';
import type { SessionData } from './auth/session.ts';
import { getCallsign } from './accounts.ts';
import { awardForEvents, resolveDeck } from './collections.ts';
import { setDeadlines, touchStale } from './actions.ts';
import { notify } from './hub.ts';
import { queueLobbyFull } from './mail.ts';
import { createBotAccount, DEFAULT_SETTINGS, mergeSettings, readSettings, scheduleBots } from './bots.ts';
import type { Settings } from './bots.ts';
import { applyAction } from '../rules/actions.ts';
import type { Action, Actor } from '../rules/actions.ts';
import { cryptoDice } from '../rules/dice.ts';
import { createGame, newIid } from '../rules/state.ts';
import { deckForGame } from '../rules/decks.ts';
import type { GameConfig, GameEvent, GameState } from '../rules/state.ts';
import type { Content, Effect, Tier } from '../rules/types.ts';
import type { TutorialContent } from '../content/tutorial.ts';
import type { QuizBank } from '../content/quiz.ts';
import type { ClaudeDeps } from './claude.ts';
import { CLAUDE_MODEL, KEY_FORMAT, budgetReport, keyStatus, readCaps, setCaps, removeKey, resolveKey, saveKey, testKey } from './claude.ts';

export const CREATE_GAME = ['admin', 'coach'] as const;
export const JOIN_MEMBER = ['member', 'coach', 'admin'] as const;
export const ADMIN = ['admin'] as const;
const TIERS: readonly Tier[] = ['beginner', 'intermediate', 'advanced'];
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

const CONTENT_FILES = ['cards/player.yaml', 'cards/gm.yaml', 'heroes.yaml', 'recipes.yaml', 'boards.yaml', 'balance.yaml', 'starters.yaml'];

/** Hash of every content file the engine loads, quiz bank included; stored per game (`content_hash`). */
export function contentHash(dir: string): string {
  const h = createHash('sha256');
  const quiz = existsSync(join(dir, 'quiz')) ? readdirSync(join(dir, 'quiz')).filter((f) => f.endsWith('.yaml')).sort().map((f) => `quiz/${f}`) : [];
  const tutorial = existsSync(join(dir, 'tutorial.yaml')) ? ['tutorial.yaml'] : [];
  for (const f of [...CONTENT_FILES, ...tutorial, ...quiz]) h.update(f + '\n').update(readFileSync(join(dir, f))).update('\n');
  return h.digest('hex');
}

export interface GamesDeps { content: Content; contentHash: string; quiz: QuizBank; claude?: ClaudeDeps; tutorial?: TutorialContent }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[A-Za-z0-9_-]{20,64}$/;

function gameId(req: Req): string {
  const id = req.params?.id ?? '';
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  return id;
}

function int(v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new HttpError(400, 'bad_body');
  return v;
}

/** Rule errors are the engine's closed set of codes: 422 with the code and nothing else. */
function ruleFail(error: string): never { throw new HttpError(422, error); }

export interface GameRow {
  id: string; type: 'open' | 'member'; max_seats: number; turn_hours: number; gm_uid: string; status: string;
  content_hash: string; state: GameState; version: number; created_by: string | null; settings: unknown; turn_minutes: number | null;
  /** Set by the scheduler and the bots when they act for a person (autopilot, auto GM): that turn earns no points. */
  noAward?: boolean;
}

/** Locks the game row and loads its state. Unknown id → 404; changed content → 409, unless `anyContent`: only for ending a game, which reads no card. */
export async function lockGame(c: PoolClient, id: string, deps: GamesDeps, anyContent = false): Promise<GameRow> {
  // Two statements on purpose: with a join, a waiter woken by the lock keeps the game_state row it read before waiting (a lost update).
  const r = await c.query<Omit<GameRow, 'state' | 'version'>>(
    'SELECT id, type, max_seats, turn_hours, gm_uid, status, content_hash, created_by, settings, turn_minutes FROM games WHERE id = $1 FOR UPDATE', [id]);
  const row = r.rows[0];
  if (!row) throw new HttpError(404, 'not_found');
  const st = (await c.query<{ state: GameState; version: number }>('SELECT state, version FROM game_state WHERE game_id = $1', [id])).rows[0];
  if (!st) throw new HttpError(404, 'not_found');
  const g: GameRow = { ...row, ...st };
  if (!anyContent && g.content_hash !== deps.contentHash) throw new HttpError(409, 'content_changed');
  return g;
}

export async function save(c: PoolClient, g: GameRow, state: GameState, events: GameEvent[]): Promise<void> {
  const stored: GameState = { ...state, events: [] }; // the raw log lives in game_events (E §5.2)
  await c.query('UPDATE game_state SET state = $2, version = version + 1, updated_at = now() WHERE game_id = $1', [g.id, JSON.stringify(stored)]);
  if (events.length > 0) {
    const pos = (await c.query<{ n: number }>('SELECT coalesce(max(pos) + 1, 0)::int AS n FROM game_events WHERE game_id = $1', [g.id])).rows[0]!.n;
    for (let i = 0; i < events.length; i++) {
      await c.query('INSERT INTO game_events (game_id, pos, event) VALUES ($1, $2, $3)', [g.id, pos + i, JSON.stringify(events[i])]);
    }
  }
  const status = state.phase === 'ended' ? 'ended' : state.phase === 'lobby' ? 'lobby' : state.phase === 'paused' ? 'paused' : 'active';
  await c.query('UPDATE games SET status = $2 WHERE id = $1', [g.id, status]);
  if (!state.config.tutorial) await awardForEvents(c, g.id, state, events, g.noAward === true); // points, in the same transaction (design §19.3); a tutorial game earns none
}

function apply(g: GameRow, actor: Actor, action: Action, deps: GamesDeps): { state: GameState; events: GameEvent[] } {
  const out = applyAction(g.state, actor, action, deps.content, cryptoDice());
  if (!out.ok) ruleFail(out.error);
  return { state: out.state, events: out.events };
}

async function seatOf(c: PoolClient | Pool, id: string, uid: string): Promise<number | null> {
  const r = await c.query<{ seat: number }>('SELECT seat FROM seats WHERE game_id = $1 AND uid = $2', [id, uid]);
  return r.rows[0]?.seat ?? null;
}

/** The game's GM; a seated player gets 403, anyone else 404 (a game that is not theirs does not exist for them). */
async function requireGm(c: PoolClient, g: GameRow, uid: string): Promise<void> {
  if (g.gm_uid === uid) return;
  if (await seatOf(c, g.id, uid) !== null) throw new HttpError(403, 'forbidden');
  throw new HttpError(404, 'not_found');
}

/** Who may run a game's table (start it, invite, add bots, change settings): its GM, the person who created it
 *  (who plays in it when a bot is the GM), or an admin. None of these routes returns hidden information. */
async function requireManager(c: PoolClient, g: GameRow, s: SessionData): Promise<void> {
  if (g.gm_uid === s.uid || g.created_by === s.uid || s.roles.includes('admin')) return;
  if (await seatOf(c, g.id, s.uid) !== null) throw new HttpError(403, 'forbidden');
  throw new HttpError(404, 'not_found');
}

/** Turn length from the body: turnMinutes (1 minute to 3 days) or the older turnHours (1 to 72). */
function turnMinutesOf(b: Record<string, unknown>): number {
  if (b.turnMinutes !== undefined) return int(b.turnMinutes, 1, 72 * 60);
  return int(b.turnHours, 1, 72) * 60;
}

function settingsOf(raw: unknown): Settings {
  if (raw === undefined) return { ...DEFAULT_SETTINGS };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new HttpError(400, 'bad_body');
  try { return mergeSettings({ ...DEFAULT_SETTINGS }, raw as Record<string, unknown>); } catch { throw new HttpError(400, 'bad_body'); }
}

const DOMAIN_NAME: Record<string, string> = { web: 'web', addressing: 'addressing', routing: 'routing', cabling: 'cabling', wireless: 'wireless', cloud: 'cloud' };
function effectText(e: Effect): string {
  const where = 'domain' in e && e.domain ? ` (${DOMAIN_NAME[e.domain] ?? e.domain})` : '';
  switch (e.e) {
    case 'fixPower': return `+${e.n} FIX${where}`;
    case 'dmg': return `+${e.n} faults cleared${where}`;
    case 'snagPower': return `+${e.n} SNAG${where}`;
    case 'cost': return `-${e.n} star cost${where}`;
    case 'draw': return `+${e.n} card drawn each turn`;
    case 'income': return `+${e.n} star income`;
    case 'handLimit': return `+${e.n} hand limit`;
    case 'duration': return `+${e.n} duration`;
    case 'heal': return `+${e.n} relapse`;
  }
}

interface InviteRow { id: string; game_id: string; uses_left: number; expired: boolean; revoked: boolean }

export function registerGames(router: Router, cfg: Config, pool: Pool, deps: GamesDeps): void {
  const { content } = deps;
  const playerHeroes = [...content.heroes.values()].filter((h) => h.side === 'player' && content.starters.player[h.id]);

  /** Session + CSRF + role set + fresh roles (the cookie's roles are trusted for 12 hours), in that order. Every caller depends on a realm role. */
  async function auth(req: Req, roles: readonly string[]): Promise<SessionData> {
    const s = await requireSession(req, cfg, pool);
    requireCsrf(req, s, cfg);
    requireRole(s, roles);
    requireFreshRoles(s);
    return s;
  }

  /** Adds one bot seat to the locked game (lobby, or an open game still taking late joiners). Returns its seat. */
  async function addBot(c: PoolClient, g: GameRow, heroId?: string): Promise<number> {
    const ids = playerHeroes.map((h) => h.id);
    const taken = new Set(g.state.seats.map((x) => x.hero));
    const hero = heroId ?? ids.find((h) => !taken.has(h)) ?? ids[g.state.seats.length % ids.length]!;
    const deck = content.starters.player[hero];
    if (!deck) throw new HttpError(400, 'bad_hero');
    const r = apply(g, { kind: 'system' }, { t: 'join', hero, deck: [...deck] }, deps);
    const seat = r.state.seats.length - 1;
    const uid = await createBotAccount(c);
    await c.query('INSERT INTO seats (game_id, seat, uid, hero, bot) VALUES ($1, $2, $3, $4, true)', [g.id, seat, uid, hero]);
    await save(c, g, r.state, r.events);
    g.state = r.state;
    return seat;
  }

  router.post('/api/games', async (req, res) => {
    const s = await auth(req, CREATE_GAME);
    const b = await readJson(req, 4096);
    if (b.type !== 'open' && b.type !== 'member') throw new HttpError(400, 'bad_body');
    const maxSeats = int(b.maxSeats, 2, b.type === 'open' ? 20 : 5);
    if (typeof b.difficulty !== 'string' || !(TIERS as readonly string[]).includes(b.difficulty)) throw new HttpError(400, 'bad_body');
    const roundCap = int(b.roundCap, 1, 30);
    const turnMinutes = turnMinutesOf(b);
    const settings = settingsOf(b.settings);
    // design §19.4: "GM uses the starter deck" defaults on for open games (anyone can join) and off otherwise
    const rawSettings = b.settings as Record<string, unknown> | undefined;
    if (typeof rawSettings?.gmStarter !== 'boolean') settings.gmStarter = b.type === 'open';
    if ((settings.claudeGm || settings.claudePlayers) && !await resolveKey(pool, deps.claude)) throw new HttpError(422, 'no_claude_key');
    // mode 'host': the creator is the GM. mode 'play': a bot is the GM and the creator takes a seat (needs b.hero).
    const mode = b.mode === undefined ? 'host' : b.mode;
    if (mode !== 'host' && mode !== 'play') throw new HttpError(400, 'bad_body');
    const bots = b.bots === undefined ? 0 : int(b.bots, 0, 19);
    const myHero = mode === 'play' ? b.hero : undefined;
    if (mode === 'play' && b.deckId === undefined && (typeof myHero !== 'string' || content.heroes.get(myHero)?.side !== 'player' || !content.starters.player[myHero])) throw new HttpError(400, 'bad_hero');
    if (bots + (mode === 'play' ? 1 : 0) > maxSeats) throw new HttpError(400, 'too_many_bots');
    // Optional own decks (collections): `gmDeckId` for the GM seat of a hosted game, `deckId` for the creator's seat in mode 'play'.
    // Without them the starter decks are used exactly as before.
    let gmHeroId: unknown = b.gmHero;
    let gmDeckCards: string[] | undefined;
    if (b.gmDeckId !== undefined) {
      if (mode !== 'host') throw new HttpError(400, 'bad_body');
      const d = await resolveDeck(pool, s, b.gmDeckId, 'gm', b.difficulty as Tier, content);
      if (b.gmHero !== undefined && b.gmHero !== d.hero) throw new HttpError(400, 'bad_gm_hero');
      gmHeroId = d.hero;
      gmDeckCards = settings.gmStarter ? undefined : d.cards; // the starter option ignores the chosen deck (its hero stays)
    }
    let myDeck: { hero: string; cards: string[] } | undefined;
    if (b.deckId !== undefined) {
      if (mode !== 'play') throw new HttpError(400, 'bad_body');
      myDeck = await resolveDeck(pool, s, b.deckId, 'player', b.difficulty as Tier, content);
    }
    const hero = typeof gmHeroId === 'string' ? content.heroes.get(gmHeroId) : undefined;
    const deck = gmDeckCards ?? (hero && content.starters.gm[hero.id]);
    if (!hero || hero.side !== 'gm' || !deck) throw new HttpError(400, 'bad_gm_hero');
    if (b.gemZone !== undefined && b.gemZone !== 'access' && b.gemZone !== 'distribution' && b.gemZone !== 'core') throw new HttpError(400, 'bad_body');
    const config: GameConfig = { type: b.type, maxSeats, difficulty: b.difficulty as Tier, roundCap, gmHero: hero.id, gmDeck: [...deck] };
    if (b.gemZone !== undefined && mode === 'host') config.gemZone = b.gemZone; // a seated creator must not choose where the Gem is
    let state: GameState;
    try { state = createGame(config, content); } catch { throw new HttpError(400, 'bad_config'); }
    const id = randomUUID();
    const started = await tx(pool, async (c) => {
      const gmUid = mode === 'play' ? await createBotAccount(c, 'Overseer') : s.uid;
      await c.query(
        `INSERT INTO games (id, type, max_seats, difficulty, round_cap, turn_hours, turn_minutes, gm_uid, gm_hero, created_by, content_hash, settings)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [id, b.type, maxSeats, b.difficulty, roundCap, Math.min(72, Math.max(1, Math.ceil(turnMinutes / 60))), turnMinutes, gmUid, hero.id, s.uid, deps.contentHash, JSON.stringify(settings)]);
      await c.query('INSERT INTO game_state (game_id, state) VALUES ($1, $2)', [id, JSON.stringify(state)]);
      if (mode === 'host' && bots === 0) return false;
      const g = await lockGame(c, id, deps);
      if (mode === 'play') {
        const seatHero = myDeck ? myDeck.hero : myHero as string;
        const seatDeck = myDeck ? myDeck.cards : content.starters.player[seatHero]!;
        const r = apply(g, { kind: 'system' }, { t: 'join', hero: seatHero, deck: [...seatDeck] }, deps);
        await c.query('SELECT 1 FROM accounts WHERE uid = $1 FOR SHARE', [s.uid]); // pairs with setCallsign's lock: no rename between join and seat
        await c.query('INSERT INTO seats (game_id, seat, uid, hero) VALUES ($1, $2, $3, $4)', [id, 0, s.uid, seatHero]);
        await save(c, g, r.state, r.events);
        g.state = r.state;
      }
      for (let i = 0; i < bots; i++) await addBot(c, g);
      if (b.start !== true || g.state.seats.length < 2) return false;
      const r = apply(g, { kind: 'gm' }, { t: 'start' }, deps);
      await save(c, g, r.state, r.events);
      await setDeadlines(c, id, r.state);
      await touchStale(c, id);
      return true;
    });
    if (started) notify(id);
    sendJson(res, 200, { gameId: id });
  });

  router.post('/api/games/:id/bots', async (req, res) => {
    const s = await auth(req, CREATE_GAME);
    const id = gameId(req);
    const b = await readJson(req, 512);
    if (b.hero !== undefined && (typeof b.hero !== 'string' || content.heroes.get(b.hero)?.side !== 'player' || !content.starters.player[b.hero])) throw new HttpError(400, 'bad_hero');
    const count = b.count === undefined ? 1 : int(b.count, 1, 19);
    await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      await requireManager(c, g, s);
      if (g.status === 'ended') throw new HttpError(409, 'game_ended');
      for (let i = 0; i < count; i++) await addBot(c, g, b.hero as string | undefined);
      await setDeadlines(c, id, g.state);
    });
    notify(id);
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/games/:id/bots/remove', async (req, res) => {
    const s = await auth(req, CREATE_GAME);
    const id = gameId(req);
    const b = await readJson(req, 256);
    const seat = int(b.seat, 0, 19);
    await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      await requireManager(c, g, s);
      const row = (await c.query<{ uid: string; bot: boolean }>('SELECT uid, bot FROM seats WHERE game_id = $1 AND seat = $2', [id, seat])).rows[0];
      if (!row?.bot) throw new HttpError(422, 'not_a_bot');
      const r = apply(g, { kind: 'system' }, { t: 'leave', seat }, deps);
      await c.query('DELETE FROM seats WHERE game_id = $1 AND seat = $2', [id, seat]);
      // Two steps so the (game_id, seat) key never collides while the later seats move down one.
      await c.query('UPDATE seats SET seat = -seat - 1000 WHERE game_id = $1 AND seat > $2', [id, seat]);
      await c.query('UPDATE seats SET seat = -seat - 1001 WHERE game_id = $1 AND seat < 0', [id]);
      await c.query('DELETE FROM accounts WHERE uid = $1 AND bot', [row.uid]);
      await save(c, g, r.state, r.events);
    });
    notify(id);
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/games/:id/settings', async (req, res) => {
    const s = await auth(req, CREATE_GAME);
    const id = gameId(req);
    const b = await readJson(req, 1024);
    await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      await requireManager(c, g, s);
      if (g.status === 'ended') throw new HttpError(409, 'game_ended');
      let next: Settings;
      const cur = readSettings(g.settings);
      try { next = mergeSettings(cur, b); } catch { throw new HttpError(400, 'bad_body'); }
      if (((next.claudeGm && !cur.claudeGm) || (next.claudePlayers && !cur.claudePlayers)) && !await resolveKey(c, deps.claude)) throw new HttpError(422, 'no_claude_key');
      const minutes = b.turnMinutes === undefined ? null : int(b.turnMinutes, 1, 72 * 60);
      await c.query('UPDATE games SET settings = $2, turn_minutes = coalesce($3, turn_minutes) WHERE id = $1', [id, JSON.stringify(next), minutes]);
      // "GM uses the starter deck" switched on before the game starts: the GM deck becomes the hero's starter deck. (Switching it off
      // does not bring a custom deck back: the deck is chosen when the game is created.)
      if (next.gmStarter && !cur.gmStarter && g.state.phase === 'lobby') {
        const starter = content.starters.gm[g.state.config.gmHero];
        const cards = starter && deckForGame(starter, g.state.config.difficulty, content);
        if (starter && cards?.ok) {
          const st: GameState = { ...g.state, config: { ...g.state.config, gmDeck: [...starter] }, nextGmIid: 1 };
          st.gmDeck = cards.cards.map((defId) => ({ iid: newIid(st, 'g'), defId }));
          await save(c, g, st, []);
          g.state = st;
        }
      }
      await scheduleBots(c, id, g.state); // switching to auto during the GM turn hands that turn to the bot
    });
    notify(id);
    sendJson(res, 200, { ok: true });
  });

  /** Whether Claude can play in this server's games (an API key is saved or set): what the settings toggles need. */
  router.get('/api/claude', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, SIGN_IN);
    sendJson(res, 200, { available: (await resolveKey(pool, deps.claude)) !== null, model: CLAUDE_MODEL });
  });

  /** The Claude API key, for admins: its status (never the key itself), save, remove and test. */
  router.get('/api/admin/claude', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, ADMIN);
    requireFreshRoles(s);
    sendJson(res, 200, { ...await keyStatus(pool, deps.claude), model: CLAUDE_MODEL });
  });

  router.post('/api/admin/claude', async (req, res) => {
    const s = await auth(req, ADMIN);
    const b = await readJson(req, 1024);
    const key = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
    if (!KEY_FORMAT.test(key)) throw new HttpError(400, 'bad_key');
    if (!deps.claude) throw new HttpError(503, 'unavailable');
    await saveKey(pool, deps.claude, key, s.uid);
    sendJson(res, 200, { ...await keyStatus(pool, deps.claude), model: CLAUDE_MODEL });
  });

  router.post('/api/admin/claude/remove', async (req, res) => {
    await auth(req, ADMIN);
    await readJson(req, 256);
    await removeKey(pool);
    sendJson(res, 200, { ...await keyStatus(pool, deps.claude), model: CLAUDE_MODEL });
  });

  /** Claude budget (spec 22.4): month spend, spend per running game, the caps; admins change the caps (logged in audit_log). */
  router.get('/api/admin/claude/budget', async (req, res) => {
    await auth(req, ADMIN);
    sendJson(res, 200, await budgetReport(pool));
  });

  router.post('/api/admin/claude/budget', async (req, res) => {
    const s = await auth(req, ADMIN);
    const b = await readJson(req, 256);
    const cur = await readCaps(pool);
    const pick = (v: unknown, old: number): number => {
      if (v === undefined) return old;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1_000_000_000_000) throw new HttpError(400, 'bad_body');
      return v;
    };
    const next = { gameCapMicro: pick(b.gameCapMicro, cur.gameCapMicro), monthCapMicro: pick(b.monthCapMicro, cur.monthCapMicro) };
    await tx(pool, (c) => setCaps(c, s.uid, next));
    sendJson(res, 200, await budgetReport(pool));
  });

  /** One tiny call with the key in use: ok, or why not (the key is wrong, no network, rate limited). */
  router.post('/api/admin/claude/test', async (req, res) => {
    await auth(req, ADMIN);
    await readJson(req, 256);
    const key = await resolveKey(pool, deps.claude);
    if (!key || !deps.claude) throw new HttpError(422, 'no_claude_key');
    sendJson(res, 200, await testKey(deps.claude.makeClient(key)));
  });

  /** Every game, for admins: public facts only (no hands, no Gem, no chat). */
  router.get('/api/admin/games', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, ADMIN);
    requireFreshRoles(s);
    const r = await pool.query<{ id: string; type: string; status: string; max_seats: number; rotation: number; round_cap: number; seats: number; bots: number; gm: string | null; gm_bot: boolean; created_at: Date; difficulty: string; gm_missed: number; gm_timeouts: number; player_timeouts: number; alerted: boolean }>(
      `SELECT g.id, g.type, g.status, g.max_seats, g.round_cap, g.difficulty, g.created_at, (gs.state->>'rotation')::int AS rotation,
              (SELECT count(*)::int FROM seats x WHERE x.game_id = g.id) AS seats,
              (SELECT count(*)::int FROM seats x WHERE x.game_id = g.id AND x.bot) AS bots,
              a.callsign AS gm, coalesce(a.bot, false) AS gm_bot,
              g.gm_missed, g.gm_timeouts, g.player_timeouts, (g.gm_missed_notified_at IS NOT NULL) AS alerted
         FROM games g JOIN game_state gs ON gs.game_id = g.id LEFT JOIN accounts a ON a.uid = g.gm_uid
        ORDER BY g.created_at DESC LIMIT 200`);
    sendJson(res, 200, r.rows.map((g) => ({
      gameId: g.id, type: g.type, status: g.status, seats: g.seats, bots: g.bots, maxSeats: g.max_seats, rotation: g.rotation, roundCap: g.round_cap,
      difficulty: g.difficulty, gm: g.gm, gmBot: g.gm_bot, createdAt: g.created_at.toISOString(),
      gmMissed: g.gm_missed, gmTimeouts: g.gm_timeouts, playerTimeouts: g.player_timeouts, gmMissedAlert: g.alerted,
    })));
  });

  /** Admin moves the GM seat to another admin or coach: not seated here, and not an admin who has looked at this board (§8, A §3.5). */
  router.post('/api/admin/games/:id/gm', async (req, res) => {
    const s = await auth(req, ADMIN);
    const id = gameId(req);
    const b = await readJson(req, 512);
    if (typeof b.callsign !== 'string' || b.callsign.trim().length < 1 || b.callsign.length > 64) throw new HttpError(400, 'bad_body');
    const callsign = b.callsign.trim();
    const out = await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      if (g.status === 'ended') throw new HttpError(409, 'game_ended');
      const t = (await c.query<{ uid: string; roles: string[]; bot: boolean }>('SELECT uid, roles, bot FROM accounts WHERE lower(callsign) = lower($1)', [callsign])).rows[0];
      if (!t || t.bot) throw new HttpError(404, 'not_found');
      if (!t.roles.includes('admin') && !t.roles.includes('coach')) throw new HttpError(403, 'not_gm_eligible');
      if (t.uid === g.gm_uid) throw new HttpError(409, 'already_gm');
      if (await seatOf(c, g.id, t.uid) !== null) throw new HttpError(409, 'seated');
      if ((await c.query('SELECT 1 FROM game_admin_views WHERE game_id = $1 AND uid = $2', [g.id, t.uid])).rowCount) throw new HttpError(403, 'admin_viewed');
      await c.query('UPDATE games SET gm_uid = $2, gm_missed = 0, gm_missed_rot = NULL, gm_missed_notified_at = NULL WHERE id = $1', [g.id, t.uid]);
      await c.query(`INSERT INTO audit_log (actor, action, subject_type, subject_id, detail) VALUES ($1, 'game.gm.handover', 'game', $2, $3)`,
        [s.uid, g.id, JSON.stringify({ from: g.gm_uid, to: t.uid, callsign })]);
      return { gameId: g.id, gm: callsign };
    });
    notify(id);
    sendJson(res, 200, out);
  });

  router.get('/api/games', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, SIGN_IN);
    const r = await pool.query<{ id: string; type: string; status: string; max_seats: number; rotation: number; round_cap: number; difficulty: string; seats: number; bots: number; is_gm: boolean; gm_bot: boolean; my_turn: boolean }>(
      `SELECT g.id, g.type, g.status, g.max_seats, g.round_cap, g.difficulty, (gs.state->>'rotation')::int AS rotation,
              (SELECT count(*)::int FROM seats x WHERE x.game_id = g.id) AS seats,
              (SELECT count(*)::int FROM seats x WHERE x.game_id = g.id AND x.bot) AS bots,
              (g.gm_uid = $1) AS is_gm, coalesce(a.bot, false) AS gm_bot,
              CASE WHEN g.gm_uid = $1 THEN gs.state->>'phase' = 'gm_turn'
                   ELSE gs.state->>'phase' = 'player_turn' AND (gs.state->'turnOrder'->((gs.state->>'turnIndex')::int))::int =
                        (SELECT y.seat FROM seats y WHERE y.game_id = g.id AND y.uid = $1) END AS my_turn
         FROM games g JOIN game_state gs ON gs.game_id = g.id LEFT JOIN accounts a ON a.uid = g.gm_uid
        WHERE (g.gm_uid = $1 OR EXISTS (SELECT 1 FROM seats y WHERE y.game_id = g.id AND y.uid = $1)) AND gs.state->'config'->'tutorial' IS NULL
        ORDER BY g.created_at DESC`, [s.uid]);
    sendJson(res, 200, r.rows.map((g) => ({
      gameId: g.id, type: g.type, status: g.status, role: g.is_gm ? 'gm' : 'player', seats: g.seats, bots: g.bots, maxSeats: g.max_seats, rotation: g.rotation,
      roundCap: g.round_cap, difficulty: g.difficulty, gmBot: g.gm_bot, myTurn: g.my_turn === true,
    })));
  });

  router.post('/api/games/:id/invites', async (req, res) => {
    const s = await auth(req, CREATE_GAME);
    const id = gameId(req);
    const b = await readJson(req, 2048);
    const uses = int(b.uses, 1, 20);
    const days = int(b.expiresDays, 1, 30);
    if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > 200)) throw new HttpError(400, 'bad_body');
    const code = randomBytes(32).toString('base64url');
    await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      if (g.gm_uid !== s.uid && g.created_by !== s.uid) {
        // The GM, the creator (seated when a bot is the GM), or an admin who holds no seat in the game; other seated players never mint invites.
        if (await seatOf(c, id, s.uid) !== null) throw new HttpError(403, 'forbidden');
        if (!s.roles.includes('admin')) throw new HttpError(404, 'not_found');
      }
      if (g.status === 'ended') throw new HttpError(409, 'game_ended');
      await c.query(
        `INSERT INTO invites (id, game_id, code_hash, uses_left, expires_at, note, created_by)
         VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6, $7)`,
        [randomUUID(), id, sha256(code), uses, days, b.note ?? null, s.uid]);
    });
    sendJson(res, 200, { url: `${cfg.publicOrigin}/join/${code}` }); // the only time the code leaves the server
  });

  router.get('/api/invites/:code', async (req, res) => {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, SIGN_IN);
    const code = req.params?.code ?? '';
    if (!CODE.test(code)) throw new HttpError(404, 'not_found');
    const r = await pool.query<{ game_id: string; type: string; max_seats: number; gm_uid: string; status: string; uses_left: number; revoked: boolean; expired: boolean; seats: number }>(
      `SELECT i.game_id, g.type, g.max_seats, g.gm_uid, g.status, i.uses_left, i.revoked, (i.expires_at IS NOT NULL AND i.expires_at <= now()) AS expired,
              (SELECT count(*)::int FROM seats x WHERE x.game_id = g.id) AS seats
         FROM invites i JOIN games g ON g.id = i.game_id WHERE i.code_hash = $1`, [sha256(code)]);
    const row = r.rows[0];
    if (!row) throw new HttpError(404, 'not_found');
    if (row.revoked || row.expired || row.uses_left <= 0 || row.status === 'ended') throw new HttpError(410, 'invite_expired');
    sendJson(res, 200, {
      gameId: row.game_id, type: row.type, gmCallsign: await getCallsign(pool, row.gm_uid), seatsLeft: Math.max(0, row.max_seats - row.seats),
      heroes: playerHeroes.map((h) => ({ id: h.id, name: h.name, colours: h.colours, passiveText: h.passive.map(effectText).join(', ') })),
    });
  });

  router.post('/api/invites/:code/join', async (req, res) => {
    const s = await auth(req, SIGN_IN);
    const code = req.params?.code ?? '';
    if (!CODE.test(code)) throw new HttpError(404, 'not_found');
    const b = await readJson(req, 1024);
    // Optional `deckId`: one of the caller's own decks (owned cards, legal, enough cards at this game's difficulty), used instead of the
    // starter. Its hero is the seat's hero; a `hero` sent along must match. Without it the starter deck of `hero` is used, as before.
    const deckId = b.deckId;
    let hero = '';
    let deck: string[] | undefined;
    if (deckId === undefined) {
      deck = typeof b.hero === 'string' ? content.starters.player[b.hero] : undefined;
      if (typeof b.hero !== 'string' || content.heroes.get(b.hero)?.side !== 'player' || !deck) throw new HttpError(400, 'bad_hero');
      hero = b.hero;
    }
    const hash = sha256(code);
    const out = await tx(pool, async (c) => {
      const pre = await c.query<{ game_id: string }>('SELECT game_id FROM invites WHERE code_hash = $1', [hash]);
      if (!pre.rows[0]) throw new HttpError(404, 'not_found');
      const g = await lockGame(c, pre.rows[0].game_id, deps); // game row first, then the invite row: one lock order
      const inv = (await c.query<InviteRow>(
        `SELECT id, game_id, uses_left, (expires_at IS NOT NULL AND expires_at <= now()) AS expired, revoked
           FROM invites WHERE code_hash = $1 FOR UPDATE`, [hash])).rows[0];
      if (!inv) throw new HttpError(404, 'not_found');
      if (inv.revoked || inv.expired || inv.uses_left <= 0 || g.status === 'ended') throw new HttpError(410, 'invite_expired');
      const allowed = g.type === 'member' ? JOIN_MEMBER : SIGN_IN;
      if (!s.roles.some((r) => (allowed as readonly string[]).includes(r))) throw new HttpError(403, 'upgrade_required');
      if (g.gm_uid === s.uid) throw new HttpError(403, 'gm_cannot_join');
      if (await seatOf(c, g.id, s.uid) !== null) throw new HttpError(409, 'already_seated');
      // an admin who has looked at this game's admin view must not also play in it
      if ((await c.query('SELECT 1 FROM game_admin_views WHERE game_id = $1 AND uid = $2', [g.id, s.uid])).rowCount) throw new HttpError(403, 'admin_viewed');
      if (deckId !== undefined) {
        const d = await resolveDeck(c, s, deckId, 'player', g.state.config.difficulty, content);
        if (b.hero !== undefined && b.hero !== d.hero) throw new HttpError(400, 'bad_hero');
        hero = d.hero;
        deck = d.cards;
      }
      const r = apply(g, { kind: 'system' }, { t: 'join', hero, deck: [...deck!] }, deps);
      const joined = r.events.find((e) => e.type === 'joined');
      if (!joined || joined.all === undefined) throw new Error('join_without_event');
      const seat = joined.all.seat;
      await c.query('SELECT 1 FROM accounts WHERE uid = $1 FOR SHARE', [s.uid]); // pairs with setCallsign's lock: no rename between join and seat
      await c.query('INSERT INTO seats (game_id, seat, uid, hero) VALUES ($1, $2, $3, $4)', [g.id, seat, s.uid, hero]);
      await c.query('UPDATE invites SET uses_left = uses_left - 1 WHERE id = $1', [inv.id]);
      await save(c, g, r.state, r.events);
      await queueLobbyFull(c, g.id, r.state, g.max_seats); // async games: the table is full, tell whoever runs it
      return { gameId: g.id, seat };
    });
    notify(out.gameId);
    sendJson(res, 200, out);
  });

  router.post('/api/games/:id/start', async (req, res) => {
    const s = await auth(req, CREATE_GAME);
    const id = gameId(req);
    await readJson(req, 256);
    await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      if (g.gm_uid !== s.uid && g.created_by !== s.uid) await requireGm(c, g, s.uid);
      const r = apply(g, { kind: 'gm' }, { t: 'start' }, deps);
      await save(c, g, r.state, r.events);
      await setDeadlines(c, g.id, r.state);
      await touchStale(c, g.id); // the 14 days run from the start until the first player action
    });
    notify(id);
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/games/:id/gem-zone', async (req, res) => {
    const s = await auth(req, CREATE_GAME);
    const id = gameId(req);
    const b = await readJson(req, 256);
    if (!('zone' in b) || (b.zone !== null && typeof b.zone !== 'string')) throw new HttpError(400, 'bad_body');
    const zone = b.zone as 'access' | 'distribution' | 'core' | null;
    await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps);
      await requireGm(c, g, s.uid);
      const r = apply(g, { kind: 'gm' }, { t: 'setGemZone', zone }, deps);
      await save(c, g, r.state, r.events);
    });
    notify(id);
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/games/:id/end', async (req, res) => {
    await auth(req, ADMIN);
    const id = gameId(req);
    await readJson(req, 256);
    await tx(pool, async (c) => {
      const g = await lockGame(c, id, deps, true);
      const r = apply(g, { kind: 'admin' }, { t: 'endGame' }, deps);
      await save(c, g, r.state, r.events);
      await c.query('DELETE FROM deadlines WHERE game_id = $1', [id]);
    });
    notify(id);
    sendJson(res, 200, { ok: true });
  });
}
