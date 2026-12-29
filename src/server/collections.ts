// Collections, decks, packs, gifts and points (design §19, arch §2.5 and §7).
//  - Starters: the player hero is the member's own pick (first sign-in screen, design §21.4); the GM side (coach) gets the first GM hero's starter at sign-in.
//    A realm role `admin` owns every card and hero by role (no rows). Hero slots 2 and 3 unlock at 3 and 8 finished games per side.
//  - Packs are rolled SERVER-SIDE ONLY, when OPENED (not when granted), with node:crypto randomInt. The roll, every random integer
//    drawn with its range and the content hash are stored on the pack row, so anyone with database access can recompute it.
//  - Points are written in the transaction that saves a game's events (see awardForEvents, called from games.save). The ledger has a
//    unique key per (uid, pool, reason, game, ref), so a retried transaction never pays twice. Bots earn nothing.
import { randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.ts';
import { tx } from './db.ts';
import { HttpError, readJson, sendJson } from './http.ts';
import type { Req, Router } from './http.ts';
import { requireCsrf, requireFreshRoles, requireRole, requireSession, SIGN_IN } from './auth/session.ts';
import type { SessionData } from './auth/session.ts';
import { COLLECTIONS_RATE, GIFT_RATE, RateLimiter } from './rateLimit.ts';
import type { GamesDeps } from './games.ts';
import { deckForGame, MAX_COPIES, validateDeck } from '../rules/decks.ts';
import type { GameEvent, GameState } from '../rules/state.ts';
import type { Content, Tier } from '../rules/types.ts';

type Q = Pool | PoolClient;
export type Side = 'player' | 'gm';
export type PackKind = 'single' | 'rare' | 'ultra' | 'welcome5';

export const GM_ROLES = ['coach', 'admin'] as const;
export const ADMIN = ['admin'] as const;
export const POINTS_PACK_PRICE = 1000;
/** A rare slot is an ultra with chance 1 in ULTRA_ODDS (design §19.3). */
export const ULTRA_ODDS = 10;
export const MAX_DECKS_PER_SIDE = 20;
export const POINTS = { turn: 10, quiz: 5, finish: 20, win: 30 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isSide = (v: unknown): v is Side => v === 'player' || v === 'gm';
const ownsAll = (roles: readonly string[]): boolean => roles.includes('admin');
const mayGm = (roles: readonly string[]): boolean => roles.some((r) => (GM_ROLES as readonly string[]).includes(r));

// ---------------------------------------------------------------- audit and points

export async function audit(c: Q, actor: string, action: string, subjectType: string, subjectId: string, detail: object = {}): Promise<void> {
  await c.query('INSERT INTO audit_log (actor, action, subject_type, subject_id, detail) VALUES ($1, $2, $3, $4, $5)', [actor, action, subjectType, subjectId, JSON.stringify(detail)]);
}

/** One ledger row and the running balance, in the caller's transaction. With a gameId the unique key makes a repeat a no-op (returns false). */
export async function addPoints(
  c: PoolClient, uid: string, pool: Side, delta: number, reason: string, gameId: string | null, ref: string, extra: { createdBy?: string; note?: string } = {},
): Promise<boolean> {
  const ins = await c.query(
    `INSERT INTO points_ledger (uid, pool, delta, reason, game_id, ref, created_by, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (uid, pool, reason, game_id, ref) WHERE game_id IS NOT NULL DO NOTHING RETURNING id`,
    [uid, pool, delta, reason, gameId, ref, extra.createdBy ?? null, extra.note ?? null]);
  if (ins.rowCount === 0) return false;
  await c.query(
    `INSERT INTO points_balances (uid, pool, balance) VALUES ($1, $2, $3)
     ON CONFLICT (uid, pool) DO UPDATE SET balance = points_balances.balance + EXCLUDED.balance`, [uid, pool, delta]);
  return true;
}

/** A finished game: the +20 and the account's finished counter (which drives hero unlocks), once per game (the ledger key makes a repeat a no-op). */
async function finishGame(c: PoolClient, uid: string, side: Side, gameId: string): Promise<void> {
  if (!await addPoints(c, uid, side, POINTS.finish, 'finish', gameId, 'end')) return;
  await c.query(`UPDATE accounts SET ${side === 'gm' ? 'finished_gm' : 'finished_player'} = ${side === 'gm' ? 'finished_gm' : 'finished_player'} + 1 WHERE uid = $1`, [uid]);
}

/**
 * Points for what a save wrote (design §19.3, arch §7.6). Called from games.save inside the game's transaction (game row locked), after the
 * events are stored. `noAward` marks an action a bot made for a person (autopilot, auto GM): not a turn they played.
 *  - player turnEnded: +10 (and +5 when that turn's quiz was right); skipped and timed-out turns pay nothing.
 *  - gmTurnEnded: +10 GM points to a human GM.
 *  - gameEnded with a winner: +20 to every human who "finished" (took at least half of their turns), +30 to the winning side's humans
 *    who took at least one turn. A game ended by an admin or by staleness has no winner and pays nothing here.
 */
export async function awardForEvents(c: PoolClient, gameId: string, state: GameState, events: GameEvent[], noAward = false): Promise<void> {
  if (!events.some((e) => e.type === 'turnEnded' || e.type === 'gmTurnEnded' || e.type === 'gameEnded')) return;
  const seatUid = new Map<number, string>();
  for (const r of (await c.query<{ seat: number; uid: string }>(
    'SELECT s.seat, s.uid FROM seats s JOIN accounts a ON a.uid = s.uid WHERE s.game_id = $1 AND NOT a.bot', [gameId])).rows) seatUid.set(r.seat, r.uid);
  const gm = (await c.query<{ gm_uid: string }>(
    'SELECT g.gm_uid FROM games g JOIN accounts a ON a.uid = g.gm_uid WHERE g.id = $1 AND NOT a.bot', [gameId])).rows[0]?.gm_uid ?? null;
  for (const e of events) {
    if (e.type === 'turnEnded' && !noAward) {
      const seat = e.all.seat;
      const uid = seatUid.get(seat);
      if (!uid) continue;
      const ref = `${state.rotation}:${seat}`;
      await addPoints(c, uid, 'player', POINTS.turn, 'turn', gameId, ref);
      const q = await c.query('SELECT 1 FROM quiz_served WHERE game_id = $1 AND turn_key = $2 AND correct IS TRUE', [gameId, ref]);
      if (q.rowCount) await addPoints(c, uid, 'player', POINTS.quiz, 'quiz', gameId, ref);
    } else if (e.type === 'gmTurnEnded' && !noAward && gm) {
      await addPoints(c, gm, 'gm', POINTS.turn, 'turn', gameId, String(e.all.rotation));
    } else if (e.type === 'gameEnded' && e.all.winner !== null) {
      const winner = e.all.winner;
      const turnsOf = async (uid: string, pool: Side): Promise<number> =>
        (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM points_ledger WHERE uid = $1 AND pool = $2 AND reason = 'turn' AND game_id = $3`, [uid, pool, gameId])).rows[0]!.n;
      for (const [seat, uid] of seatUid) {
        const turns = await turnsOf(uid, 'player');
        // rotations that started while the seat was in the turn order: the join happened in rotation 1 + (rotations closed before it)
        const jr = (await c.query<{ r: number }>(
          `SELECT 1 + count(*)::int AS r FROM game_events e
            WHERE e.game_id = $1 AND e.event->>'type' IN ('gmTurnEnded', 'gmTimedOut')
              AND e.pos < coalesce((SELECT max(pos) FROM game_events WHERE game_id = $1 AND event->>'type' = 'joined' AND (event->'all'->>'seat')::int = $2), 0)`,
          [gameId, seat])).rows[0]!.r;
        const possible = Math.max(1, state.rotation - jr + 1);
        if (turns * 2 >= possible && turns >= 1) await finishGame(c, uid, 'player', gameId);
        if (winner === 'players' && turns >= 1) await addPoints(c, uid, 'player', POINTS.win, 'win', gameId, 'end');
      }
      if (gm) {
        const turns = await turnsOf(gm, 'gm');
        if (turns >= 1 && turns * 2 >= Math.max(1, state.rotation)) await finishGame(c, gm, 'gm', gameId);
        if (winner === 'gm' && turns >= 1) await addPoints(c, gm, 'gm', POINTS.win, 'win', gameId, 'end');
      }
    }
  }
}

// ---------------------------------------------------------------- packs: the roll

type SlotType = 'normal' | 'rare' | 'ultra';
type Rarity = 'normal' | 'rare' | 'ultra';
export interface Roll { slot: SlotType; rarity: Rarity; card: string; draws: { range: number; value: number }[]; fallbackFrom?: Rarity }

const rep = <T>(x: T, n: number): T[] => Array.from({ length: n }, () => x);
export const PACK_SLOTS: Record<PackKind, SlotType[]> = {
  single: [...rep<SlotType>('normal', 4), 'rare'],
  rare: rep<SlotType>('rare', 10),
  ultra: [...rep<SlotType>('normal', 34), ...rep<SlotType>('rare', 15), 'ultra'],
  welcome5: rep<SlotType>('rare', 5),
};

const poolCache = new WeakMap<Content, Map<string, string[]>>();
/** The cards a pack of this side can hold at this rarity: not heroes, not recipe results, sorted by id (so a roll can be recomputed). */
export function packPool(content: Content, side: Side, rarity: Rarity): string[] {
  let m = poolCache.get(content);
  if (!m) { m = new Map(); poolCache.set(content, m); }
  const key = `${side}:${rarity}`;
  let p = m.get(key);
  if (!p) {
    const results = new Set(content.recipes.map((r) => r.result));
    p = [...content.cards.values()].filter((c) => c.side === side && c.rarity === rarity && !results.has(c.id) && !content.heroes.has(c.id)).map((c) => c.id).sort();
    m.set(key, p);
  }
  return p;
}

/** Rolls one pack. `rand(n)` must return a uniform integer in [0, n); the default is node:crypto's rejection-sampled randomInt. */
export function rollPack(content: Content, side: Side, kind: PackKind, rand: (n: number) => number = (n) => randomInt(n)): { contents: string[]; rolls: Roll[] } {
  const rolls: Roll[] = [];
  for (const slot of PACK_SLOTS[kind]) {
    const draws: Roll['draws'] = [];
    let rarity: Rarity = slot === 'normal' ? 'normal' : 'ultra';
    if (slot === 'rare') {
      const v = rand(ULTRA_ODDS);
      draws.push({ range: ULTRA_ODDS, value: v });
      rarity = v === 0 ? 'ultra' : 'rare';
    }
    let pool = packPool(content, side, rarity);
    let fallbackFrom: Rarity | undefined;
    // a catalogue with no card at this rarity: fall back one step down (recorded), never fail an opening
    for (const lower of ['rare', 'normal'] as const) {
      if (pool.length > 0) break;
      fallbackFrom ??= rarity;
      rarity = lower;
      pool = packPool(content, side, rarity);
    }
    if (pool.length === 0) throw new Error('empty_pool');
    const idx = rand(pool.length);
    draws.push({ range: pool.length, value: idx });
    rolls.push({ slot, rarity, card: pool[idx]!, draws, ...(fallbackFrom ? { fallbackFrom } : {}) });
  }
  return { contents: rolls.map((r) => r.card), rolls };
}

async function addCards(c: PoolClient, uid: string, side: Side, ids: string[]): Promise<void> {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [id, n] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) { // fixed order: concurrent openers cannot deadlock
    await c.query(
      `INSERT INTO collection_cards (uid, card_id, side, copies) VALUES ($1, $2, $3, $4)
       ON CONFLICT (uid, card_id) DO UPDATE SET copies = collection_cards.copies + EXCLUDED.copies`, [uid, id, side, n]);
  }
}

/** One grant row (why) and its unopened packs. `kinds` lists each pack's kind. Returns the pack ids. */
export async function grantPacks(
  c: PoolClient, o: { uid: string; side: Side; source: 'gift' | 'points' | 'welcome' | 'purchase'; kinds: PackKind[]; grantKind?: string; giftId?: string; note?: string },
): Promise<string[]> {
  const grantId = randomUUID();
  await c.query(
    'INSERT INTO pack_grants (id, uid, source, gift_id, side, kind, qty, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [grantId, o.uid, o.source, o.giftId ?? null, o.side, o.grantKind ?? o.kinds[0]!, o.kinds.length, o.note ?? null]);
  const ids: string[] = [];
  for (const kind of o.kinds) {
    const id = randomUUID();
    await c.query('INSERT INTO packs (id, uid, side, kind, grant_id) VALUES ($1, $2, $3, $4, $5)', [id, o.uid, o.side, kind, grantId]);
    ids.push(id);
  }
  return ids;
}

// ---------------------------------------------------------------- starters, heroes, welcome gift

const firstHero = (content: Content, side: Side): string | undefined => Object.keys(content.starters[side])[0];

async function grantHero(c: PoolClient, content: Content, uid: string, side: Side, hero: string, slot: number, source: 'first' | 'unlock_3' | 'unlock_8'): Promise<boolean> {
  const starter = content.starters[side][hero];
  if (!starter) throw new Error('no_starter');
  const ins = await c.query('INSERT INTO heroes_owned (uid, hero_id, side, slot, source) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING 1', [uid, hero, side, slot, source]);
  if (ins.rowCount === 0) return false;
  await addCards(c, uid, side, starter); // the starter deck is always fully owned
  const valid = validateDeck(hero, starter, side, content).length === 0;
  await c.query(
    `INSERT INTO decks (id, uid, side, name, hero, cards, is_starter, valid) VALUES ($1, $2, $3, $4, $5, $6, true, $7)`,
    [randomUUID(), uid, side, `${content.heroes.get(hero)?.name ?? hero} starter`.slice(0, 40), hero, JSON.stringify(starter), valid]);
  return true;
}

/**
 * Idempotent first-sign-in grants: the starter hero and deck of the GM side when the roles allow it (the player hero is picked); the member
 * welcome gift once per account. Safe to call on every sign-in and from the collection routes (accounts that signed in before this existed).
 */
export async function ensureGrants(pool: Pool, deps: GamesDeps, uid: string, roles: readonly string[]): Promise<void> {
  const row = (await pool.query<{ welcome: boolean; has_g: boolean }>(
    `SELECT a.welcome_gift_at IS NULL AS welcome,
            EXISTS (SELECT 1 FROM heroes_owned h WHERE h.uid = a.uid AND h.side = 'gm') AS has_g
       FROM accounts a WHERE a.uid = $1 AND NOT a.bot`, [uid])).rows[0];
  if (!row) return;
  const all = ownsAll(roles);
  const wantWelcome = row.welcome && roles.includes('member');
  // the player hero is the member's own pick (POST /api/heroes/pick, slot 1, design §21.4); only the GM side is granted
  const wantG = !all && !row.has_g && mayGm(roles);
  if (!wantWelcome && !wantG) return;
  await tx(pool, async (c) => {
    // the account row is the lock: two callbacks for one account (two pods) take turns, and the second finds everything done
    const a = (await c.query<{ welcome: boolean }>('SELECT welcome_gift_at IS NULL AS welcome FROM accounts WHERE uid = $1 FOR UPDATE', [uid])).rows[0];
    if (!a) return;
    const content = deps.content;
    if (wantG) { const h = firstHero(content, 'gm'); if (h) await grantHero(c, content, uid, 'gm', h, 1, 'first'); }
    if (wantWelcome && a.welcome) {
      await c.query('UPDATE accounts SET welcome_gift_at = now() WHERE uid = $1 AND welcome_gift_at IS NULL', [uid]);
      await grantPacks(c, { uid, side: 'player', source: 'welcome', kinds: ['welcome5', 'single', 'single', 'single'], grantKind: 'welcome', note: 'member welcome gift' });
      await audit(c, 'system', 'gift.welcome', 'account', uid, { packs: ['welcome5', 'single', 'single', 'single'] });
    }
  });
}

/** The hook the sign-in routes call after the account row is written. A failure is logged (class only) and never blocks sign-in. */
export function signInHook(pool: Pool, deps: GamesDeps): (uid: string, roles: string[]) => Promise<void> {
  return async (uid, roles) => {
    try { await ensureGrants(pool, deps, uid, roles); } catch (e) { console.error(`grants ${e instanceof Error ? e.constructor.name : typeof e}`); }
  };
}

// ---------------------------------------------------------------- decks and ownership

export async function ownedCards(q: Q, uid: string): Promise<Map<string, number>> {
  const r = await q.query<{ card_id: string; copies: number }>('SELECT card_id, copies FROM collection_cards WHERE uid = $1', [uid]);
  return new Map(r.rows.map((x) => [x.card_id, x.copies]));
}

export async function ownedHeroes(q: Q, uid: string): Promise<Set<string>> {
  const r = await q.query<{ hero_id: string }>('SELECT hero_id FROM heroes_owned WHERE uid = $1', [uid]);
  return new Set(r.rows.map((x) => x.hero_id));
}

/** True when every card is owned in enough copies (at most MAX_COPIES usable per card); `owned` null = owns everything (admin role). */
export function cardsOwned(cards: readonly string[], owned: Map<string, number> | null): boolean {
  if (owned === null) return true;
  const counts = new Map<string, number>();
  for (const id of cards) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [id, n] of counts) if (n > Math.min(owned.get(id) ?? 0, MAX_COPIES)) return false;
  return true;
}

interface DeckRow { id: string; uid: string; side: Side; name: string; hero: string; cards: string[]; is_starter: boolean; created_at: Date; updated_at: Date }

/**
 * A deck for use in a game (join, create): the deck must be the account's own, live, and of this side; every card and the hero owned
 * (admin: by role); legal under the engine's validateDeck; and at least 30 cards must remain at the game's difficulty (deckForGame).
 * 404 not_found (also for someone else's deck), 422 not_owned, 422 deck_invalid with the engine's DeckError list, 422 deck_too_small.
 * Returns the full deck (the engine filters by tier itself at join).
 */
export async function resolveDeck(q: Q, who: { uid: string; roles: readonly string[] }, deckId: unknown, side: Side, difficulty: Tier, content: Content): Promise<{ hero: string; cards: string[] }> {
  if (typeof deckId !== 'string' || !UUID.test(deckId)) throw new HttpError(400, 'bad_deck');
  const d = (await q.query<DeckRow>('SELECT id, uid, side, name, hero, cards, is_starter, created_at, updated_at FROM decks WHERE id = $1 AND uid = $2 AND deleted_at IS NULL', [deckId, who.uid])).rows[0];
  if (!d) throw new HttpError(404, 'not_found');
  if (d.side !== side) throw new HttpError(422, 'deck_wrong_side');
  const all = ownsAll(who.roles);
  const owned = all ? null : await ownedCards(q, who.uid);
  const heroes = all ? null : await ownedHeroes(q, who.uid);
  if (!cardsOwned(d.cards, owned) || (heroes !== null && !heroes.has(d.hero))) throw new HttpError(422, 'not_owned');
  const errs = validateDeck(d.hero, d.cards, side, content);
  if (errs.length > 0) throw new HttpError(422, 'deck_invalid', errs);
  if (!deckForGame(d.cards, difficulty, content).ok) throw new HttpError(422, 'deck_too_small');
  return { hero: d.hero, cards: d.cards };
}

// ---------------------------------------------------------------- routes

/** Unknown fields are refused. */
function only(b: Record<string, unknown>, keys: readonly string[]): void {
  for (const k of Object.keys(b)) if (!keys.includes(k)) throw new HttpError(400, 'bad_body');
}
function intIn(v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new HttpError(400, 'bad_body');
  return v;
}
function noteOf(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, 'bad_body');
  const t = v.trim();
  if (t.length < 1 || t.length > 200 || /[\p{Cc}\p{Cf}]/u.test(t)) throw new HttpError(400, 'bad_body');
  return t;
}
function nameOf(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, 'bad_body');
  const t = v.trim();
  if (!/^[\p{L}\p{N} _.'-]{1,40}$/u.test(t)) throw new HttpError(400, 'bad_body');
  return t;
}
function idParam(req: Req): string {
  const id = req.params?.id ?? '';
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  return id;
}

export function registerCollections(router: Router, cfg: Config, pool: Pool, deps: GamesDeps): void {
  const { content } = deps;
  const writeLimit = new RateLimiter(COLLECTIONS_RATE);
  const giftLimit = new RateLimiter(GIFT_RATE);

  async function read(req: Req): Promise<SessionData> {
    const s = await requireSession(req, cfg, pool);
    requireRole(s, SIGN_IN);
    return s;
  }
  /** Session + CSRF + role + a per-account request budget, in that order. */
  async function write(req: Req, lim: RateLimiter = writeLimit): Promise<SessionData> {
    const s = await requireSession(req, cfg, pool);
    requireCsrf(req, s, cfg);
    requireRole(s, SIGN_IN);
    if (!lim.hit(s.uid)) throw new HttpError(429, 'rate_limited');
    return s;
  }

  const deckView = (d: DeckRow) => {
    const errors = validateDeck(d.hero, d.cards, d.side, content); // never trust a stored flag: content may have changed
    return { id: d.id, side: d.side, name: d.name, hero: d.hero, cards: d.cards, isStarter: d.is_starter, valid: errors.length === 0, errors, updatedAt: d.updated_at.toISOString() };
  };

  const finished = async (q: Q, uid: string, side: Side): Promise<number> =>
    (await q.query<{ n: number }>(`SELECT ${side === 'gm' ? 'finished_gm' : 'finished_player'} AS n FROM accounts WHERE uid = $1`, [uid])).rows[0]?.n ?? 0;
  const allowedSlots = (done: number): number => 1 + (done >= 3 ? 1 : 0) + (done >= 8 ? 1 : 0);

  router.get('/api/collection', async (req, res) => {
    const s = await read(req);
    await ensureGrants(pool, deps, s.uid, s.roles); // idempotent: covers sessions that began before collections existed
    if (ownsAll(s.roles)) { sendJson(res, 200, { all: true, cards: [], heroes: [], heroSlots: null }); return; }
    const cards = (await pool.query<{ card_id: string; side: Side; copies: number }>('SELECT card_id, side, copies FROM collection_cards WHERE uid = $1 ORDER BY card_id', [s.uid])).rows;
    const heroes = (await pool.query<{ hero_id: string; side: Side; slot: number }>('SELECT hero_id, side, slot FROM heroes_owned WHERE uid = $1 ORDER BY side, slot', [s.uid])).rows;
    const slots: Record<string, { owned: number; allowed: number }> = {};
    for (const side of ['player', 'gm'] as const) slots[side] = { owned: heroes.filter((h) => h.side === side).length, allowed: allowedSlots(await finished(pool, s.uid, side)) };
    sendJson(res, 200, {
      all: false,
      cards: cards.map((r) => ({ id: r.card_id, side: r.side, copies: r.copies })),
      heroes: heroes.map((h) => ({ id: h.hero_id, side: h.side, slot: h.slot })),
      heroSlots: slots,
    });
  });

  /** Unlocked hero slots (slot 2 at 3 finished games, slot 3 at 8, per side): the hero's starter deck comes with it. */
  router.post('/api/heroes/pick', async (req, res) => {
    const s = await write(req);
    const b = await readJson(req, 512);
    only(b, ['side', 'hero']);
    if (!isSide(b.side) || typeof b.hero !== 'string' || !content.starters[b.side][b.hero]) throw new HttpError(400, 'bad_hero');
    if (ownsAll(s.roles)) throw new HttpError(409, 'owns_all');
    if (b.side === 'gm' && !mayGm(s.roles)) throw new HttpError(403, 'forbidden');
    const side = b.side, hero = b.hero;
    await tx(pool, async (c) => {
      await c.query('SELECT 1 FROM accounts WHERE uid = $1 FOR UPDATE', [s.uid]);
      const have = (await c.query<{ hero_id: string; slot: number }>('SELECT hero_id, slot FROM heroes_owned WHERE uid = $1 AND side = $2', [s.uid, side])).rows;
      if (have.some((h) => h.hero_id === hero)) throw new HttpError(409, 'already_owned');
      const allowed = allowedSlots(await finished(c, s.uid, side));
      if (have.length >= allowed) throw new HttpError(422, 'no_free_slot');
      const slot = [1, 2, 3].find((n) => !have.some((h) => h.slot === n))!;
      await grantHero(c, content, s.uid, side, hero, slot, slot === 1 ? 'first' : slot === 2 ? 'unlock_3' : 'unlock_8');
    });
    sendJson(res, 200, { ok: true });
  });

  // ---- decks
  router.get('/api/decks', async (req, res) => {
    const s = await read(req);
    await ensureGrants(pool, deps, s.uid, s.roles);
    const r = await pool.query<DeckRow>('SELECT id, uid, side, name, hero, cards, is_starter, created_at, updated_at FROM decks WHERE uid = $1 AND deleted_at IS NULL ORDER BY side, is_starter DESC, created_at', [s.uid]);
    sendJson(res, 200, { decks: r.rows.map(deckView) });
  });

  /** Checks a deck body against the catalogue and the account's collection. Legality (size, copies, rares, colours) is NOT a refusal:
   *  an unfinished deck is saved as a draft and the errors are returned; the game routes check again. Ownership and unknown ids are refused. */
  async function checkDeckBody(q: Q, s: SessionData, side: Side, hero: unknown, cards: unknown): Promise<{ hero: string; cards: string[] }> {
    if (typeof hero !== 'string' || content.heroes.get(hero)?.side !== side) throw new HttpError(400, 'bad_hero');
    if (!Array.isArray(cards) || cards.length > 100 || !cards.every((c) => typeof c === 'string' && c.length >= 1 && c.length <= 64)) throw new HttpError(400, 'bad_body');
    const ids = cards as string[];
    const unknown_ = ids.filter((id) => !content.cards.has(id) || content.cards.get(id)!.side !== side);
    if (unknown_.length > 0) throw new HttpError(422, 'deck_invalid', [...new Set(unknown_.map((id) => (content.cards.has(id) ? 'wrong_side' : 'unknown_card')))]);
    const all = ownsAll(s.roles);
    const owned = all ? null : await ownedCards(q, s.uid);
    const heroes = all ? null : await ownedHeroes(q, s.uid);
    if (!cardsOwned(ids, owned) || (heroes !== null && !heroes.has(hero))) throw new HttpError(422, 'not_owned');
    return { hero, cards: ids };
  }

  router.post('/api/decks', async (req, res) => {
    const s = await write(req);
    const b = await readJson(req, 8 * 1024);
    only(b, ['side', 'hero', 'name', 'cards']);
    if (!isSide(b.side)) throw new HttpError(400, 'bad_body');
    if (b.side === 'gm' && !mayGm(s.roles)) throw new HttpError(403, 'forbidden');
    const side = b.side;
    const name = nameOf(b.name);
    const out = await tx(pool, async (c) => {
      await c.query('SELECT 1 FROM accounts WHERE uid = $1 FOR UPDATE', [s.uid]); // serialises the 20-deck cap
      const d = await checkDeckBody(c, s, side, b.hero, b.cards);
      const n = (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM decks WHERE uid = $1 AND side = $2 AND deleted_at IS NULL', [s.uid, side])).rows[0]!.n;
      if (n >= MAX_DECKS_PER_SIDE) throw new HttpError(409, 'too_many_decks');
      const row = (await c.query<DeckRow>(
        `INSERT INTO decks (id, uid, side, name, hero, cards, valid) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, uid, side, name, hero, cards, is_starter, created_at, updated_at`,
        [randomUUID(), s.uid, side, name, d.hero, JSON.stringify(d.cards), validateDeck(d.hero, d.cards, side, content).length === 0])).rows[0]!;
      return deckView(row);
    });
    sendJson(res, 200, out);
  });

  router.post('/api/decks/:id', async (req, res) => {
    const s = await write(req);
    const id = idParam(req);
    const b = await readJson(req, 8 * 1024);
    only(b, ['name', 'hero', 'cards']);
    const out = await tx(pool, async (c) => {
      const cur = (await c.query<DeckRow>('SELECT id, uid, side, name, hero, cards, is_starter, created_at, updated_at FROM decks WHERE id = $1 AND uid = $2 AND deleted_at IS NULL FOR UPDATE', [id, s.uid])).rows[0];
      if (!cur) throw new HttpError(404, 'not_found');
      if (cur.is_starter) throw new HttpError(409, 'starter_deck'); // starters stay as granted; build a new deck from them instead
      const name = b.name === undefined ? cur.name : nameOf(b.name);
      const d = await checkDeckBody(c, s, cur.side, b.hero === undefined ? cur.hero : b.hero, b.cards === undefined ? cur.cards : b.cards);
      const row = (await c.query<DeckRow>(
        `UPDATE decks SET name = $2, hero = $3, cards = $4, valid = $5, updated_at = now() WHERE id = $1
         RETURNING id, uid, side, name, hero, cards, is_starter, created_at, updated_at`,
        [id, name, d.hero, JSON.stringify(d.cards), validateDeck(d.hero, d.cards, cur.side, content).length === 0])).rows[0]!;
      return deckView(row);
    });
    sendJson(res, 200, out);
  });

  router.post('/api/decks/:id/delete', async (req, res) => {
    const s = await write(req);
    const id = idParam(req);
    await readJson(req, 256);
    const cur = (await pool.query<{ is_starter: boolean }>('SELECT is_starter FROM decks WHERE id = $1 AND uid = $2 AND deleted_at IS NULL', [id, s.uid])).rows[0];
    if (!cur) throw new HttpError(404, 'not_found');
    if (cur.is_starter) throw new HttpError(409, 'starter_deck');
    await pool.query('UPDATE decks SET deleted_at = now() WHERE id = $1 AND uid = $2', [id, s.uid]);
    sendJson(res, 200, { ok: true });
  });

  // ---- packs
  const packView = (p: { id: string; side: Side; kind: PackKind; state: string; created_at: Date; opened_at: Date | null; contents: string[] | null; rolls: Roll[] | null }) => ({
    id: p.id, side: p.side, kind: p.kind, state: p.state, createdAt: p.created_at.toISOString(), openedAt: p.opened_at?.toISOString() ?? null,
    cards: p.contents ? p.contents.map((id, i) => ({ id, rarity: p.rolls?.[i]?.rarity ?? content.cards.get(id)?.rarity ?? 'normal' })) : null,
  });

  router.get('/api/packs', async (req, res) => {
    const s = await read(req);
    const r = await pool.query(
      `SELECT id, side, kind, state, created_at, opened_at, NULL::jsonb AS contents, NULL::jsonb AS rolls FROM packs
        WHERE uid = $1 AND state <> 'revoked' ORDER BY created_at DESC, id LIMIT 200`, [s.uid]);
    sendJson(res, 200, { packs: r.rows.map(packView) });
  });

  router.get('/api/packs/:id', async (req, res) => {
    const s = await read(req);
    const id = idParam(req);
    const p = (await pool.query('SELECT id, side, kind, state, created_at, opened_at, contents, rolls FROM packs WHERE id = $1 AND uid = $2', [id, s.uid])).rows[0];
    if (!p) throw new HttpError(404, 'not_found'); // someone else's pack does not exist for you
    sendJson(res, 200, packView(p));
  });

  router.post('/api/packs/:id/open', async (req, res) => {
    const s = await write(req);
    const id = idParam(req);
    await readJson(req, 256);
    const out = await tx(pool, async (c) => {
      const p = (await c.query<{ id: string; side: Side; kind: PackKind; state: string; created_at: Date; opened_at: Date | null; contents: string[] | null; rolls: Roll[] | null }>(
        'SELECT id, side, kind, state, created_at, opened_at, contents, rolls FROM packs WHERE id = $1 AND uid = $2 FOR UPDATE', [id, s.uid])).rows[0];
      if (!p) throw new HttpError(404, 'not_found');
      if (p.state === 'opened') return { ...packView(p), alreadyOpened: true }; // the stored result, never a second roll
      if (p.state !== 'unopened') throw new HttpError(409, 'pack_unavailable');
      const r = rollPack(content, p.side, p.kind);
      const row = (await c.query(
        `UPDATE packs SET state = 'opened', opened_at = now(), content_version = $2, contents = $3, rolls = $4 WHERE id = $1
         RETURNING id, side, kind, state, created_at, opened_at, contents, rolls`, [id, deps.contentHash, JSON.stringify(r.contents), JSON.stringify(r.rolls)])).rows[0];
      await addCards(c, s.uid, p.side, r.contents);
      return { ...packView(row), alreadyOpened: false };
    });
    sendJson(res, 200, out);
  });

  router.post('/api/packs/buy-with-points', async (req, res) => {
    const s = await write(req);
    const b = await readJson(req, 256);
    only(b, ['side']);
    if (!isSide(b.side)) throw new HttpError(400, 'bad_body');
    if (b.side === 'gm' && !mayGm(s.roles)) throw new HttpError(403, 'forbidden');
    const side = b.side;
    const out = await tx(pool, async (c) => {
      // the balance row is the lock: concurrent buys line up here, and the check and the debit see the same number
      const bal = (await c.query<{ balance: number }>('SELECT balance FROM points_balances WHERE uid = $1 AND pool = $2 FOR UPDATE', [s.uid, side])).rows[0];
      if (!bal || bal.balance < POINTS_PACK_PRICE) throw new HttpError(422, 'not_enough_points');
      const [packId] = await grantPacks(c, { uid: s.uid, side, source: 'points', kinds: ['single'] });
      await c.query(`INSERT INTO points_ledger (uid, pool, delta, reason, ref) VALUES ($1, $2, $3, 'spend_pack', $4)`, [s.uid, side, -POINTS_PACK_PRICE, packId]);
      const left = (await c.query<{ balance: number }>('UPDATE points_balances SET balance = balance - $3 WHERE uid = $1 AND pool = $2 RETURNING balance', [s.uid, side, POINTS_PACK_PRICE])).rows[0]!.balance;
      return { packId, balance: left };
    });
    sendJson(res, 200, out);
  });

  router.get('/api/points', async (req, res) => {
    const s = await read(req);
    const bal = (await pool.query<{ pool: Side; balance: number }>('SELECT pool, balance FROM points_balances WHERE uid = $1', [s.uid])).rows;
    const recent = (await pool.query<{ pool: Side; delta: number; reason: string; created_at: Date }>(
      'SELECT pool, delta, reason, created_at FROM points_ledger WHERE uid = $1 ORDER BY id DESC LIMIT 50', [s.uid])).rows;
    sendJson(res, 200, {
      player: bal.find((x) => x.pool === 'player')?.balance ?? 0,
      gm: bal.find((x) => x.pool === 'gm')?.balance ?? 0,
      packPrice: POINTS_PACK_PRICE,
      recent: recent.map((r) => ({ pool: r.pool, delta: r.delta, reason: r.reason, at: r.created_at.toISOString() })),
    });
  });

  // ---- admin gifts
  /** Gift packs or grant points, to one account (by callsign) or to every human seat of a game; a note is required; every gift is audited.
   *  Packs: kind `single`, 1-20. Points: 1-100000. side `gm` needs the target to hold coach or admin; for a game target, `gm` means its human GM. */
  router.post('/api/admin/gifts', async (req, res) => {
    const s = await write(req, giftLimit);
    requireRole(s, ADMIN);
    requireFreshRoles(s);
    const b = await readJson(req, 2048);
    only(b, ['kind', 'side', 'qty', 'amount', 'callsign', 'gameId', 'note', 'key']);
    if (b.kind !== 'packs' && b.kind !== 'points') throw new HttpError(400, 'bad_body');
    if (!isSide(b.side)) throw new HttpError(400, 'bad_body');
    const kind = b.kind, side = b.side;
    const qty = kind === 'packs' ? intIn(b.qty, 1, 20) : intIn(b.amount, 1, 100_000);
    if (kind === 'packs' ? b.amount !== undefined : b.qty !== undefined) throw new HttpError(400, 'bad_body');
    const note = noteOf(b.note);
    if ((b.callsign === undefined) === (b.gameId === undefined)) throw new HttpError(400, 'bad_body'); // exactly one target
    if (b.callsign !== undefined && (typeof b.callsign !== 'string' || !/^[A-Za-z0-9_-]{3,16}$/.test(b.callsign))) throw new HttpError(400, 'bad_body');
    if (b.gameId !== undefined && (typeof b.gameId !== 'string' || !UUID.test(b.gameId))) throw new HttpError(400, 'bad_body');
    if (b.key !== undefined && (typeof b.key !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(b.key))) throw new HttpError(400, 'bad_body');
    const out = await tx(pool, async (c) => {
      let targets: { uid: string; roles: string[] }[];
      if (typeof b.callsign === 'string') {
        targets = (await c.query<{ uid: string; roles: string[] }>('SELECT uid, roles FROM accounts WHERE lower(callsign) = lower($1) AND NOT bot', [b.callsign])).rows;
        if (targets.length === 0) throw new HttpError(404, 'not_found');
      } else {
        const g = (await c.query<{ gm_uid: string }>('SELECT gm_uid FROM games WHERE id = $1', [b.gameId])).rows[0];
        if (!g) throw new HttpError(404, 'not_found');
        targets = side === 'gm'
          ? (await c.query<{ uid: string; roles: string[] }>('SELECT uid, roles FROM accounts WHERE uid = $1 AND NOT bot', [g.gm_uid])).rows
          : (await c.query<{ uid: string; roles: string[] }>('SELECT a.uid, a.roles FROM seats x JOIN accounts a ON a.uid = x.uid WHERE x.game_id = $1 AND NOT a.bot ORDER BY x.seat', [b.gameId])).rows;
        if (targets.length === 0) throw new HttpError(422, 'no_recipients');
      }
      if (side === 'gm' && targets.some((t) => !mayGm(t.roles))) throw new HttpError(422, 'gm_side_not_allowed');
      const giftId = randomUUID();
      const ins = await c.query(
        `INSERT INTO gifts (id, kind, target, target_uid, game_id, side, pack_kind, qty, note, created_by, idem_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (created_by, idem_key) WHERE idem_key IS NOT NULL DO NOTHING RETURNING id`,
        [giftId, kind, b.gameId ? 'game' : 'account', b.gameId ? null : targets[0]!.uid, b.gameId ?? null, side, kind === 'packs' ? 'single' : null, qty, note, s.uid, b.key ?? null]);
      if (ins.rowCount === 0) { // the same key again: the first call already did it
        const first = (await c.query<{ id: string }>('SELECT id FROM gifts WHERE created_by = $1 AND idem_key = $2', [s.uid, b.key])).rows[0]!;
        return { giftId: first.id, recipients: null as number | null, replayed: true };
      }
      for (const t of targets) {
        if (kind === 'packs') await grantPacks(c, { uid: t.uid, side, source: 'gift', kinds: rep<PackKind>('single', qty), giftId, note });
        else await addPoints(c, t.uid, side, qty, 'admin_grant', null, giftId, { createdBy: s.uid, note });
      }
      await audit(c, s.uid, kind === 'packs' ? 'gift.packs' : 'gift.points', 'gift', giftId, { side, qty, note, recipients: targets.map((t) => t.uid), gameId: b.gameId ?? null });
      return { giftId, recipients: targets.length, replayed: false };
    });
    sendJson(res, 200, out);
  });
}
