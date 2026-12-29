// Claude as a player or as the Game Master. An admin saves an Anthropic API key (sealed in the database) or the server
// has ANTHROPIC_API_KEY. A Claude bot reads a plain description of its own view and a numbered list of legal moves
// (src/rules/moves.ts) and answers with the ids it plays, so it can neither see hidden information nor make up an action.
import Anthropic from '@anthropic-ai/sdk';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { textBlocked } from './accounts.ts';
import type { Move } from '../rules/moves.ts';

export const CLAUDE_MODEL = 'claude-opus-5-5';
const KEY_NAME = 'anthropic_api_key';
// Price per million tokens, in USD, for CLAUDE_MODEL. Check https://docs.claude.com pricing and update here only.
// (Assumed: input $5, output $25, cache write 1.25x input, cache read 0.1x input.)
export const PRICE_USD_PER_MTOK = { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } as const;
// USD -> EUR; check https://docs.claude.com pricing / a current rate and adjust.
export const USD_TO_EUR = 0.92;
/** What one call is assumed to cost while it is in flight (micro-euro): the cap check reserves this. */
export const RESERVE_MICRO = 30_000;
export const DEFAULT_CAPS = { gameCapMicro: 1_000_000, monthCapMicro: 20_000_000 } as const;

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }
/** Called with the usage of a call as soon as the API has answered, even if the answer is then unusable. */
export type Meter = (u: Usage) => void;

/** Cost of a call in micro-euro, rounded up. */
export function costMicro(u: Usage): number {
  const usd = (u.input * PRICE_USD_PER_MTOK.input + u.output * PRICE_USD_PER_MTOK.output
    + u.cacheWrite * PRICE_USD_PER_MTOK.cacheWrite + u.cacheRead * PRICE_USD_PER_MTOK.cacheRead) / 1_000_000;
  return Math.ceil(usd * USD_TO_EUR * 1_000_000);
}

export const KEY_FORMAT = /^sk-ant-[A-Za-z0-9_-]{20,250}$/;

/** The part of the SDK client this module uses; tests pass a fake. */
export interface ClaudeLike {
  beta: { messages: { create(body: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.Messages.BetaMessage> } };
}

export interface ClaudeDeps {
  dataKey: Buffer;
  envKey: string | null;
  makeClient: (apiKey: string) => ClaudeLike;
}

export function claudeDeps(dataKey: Buffer, envKey: string | null): ClaudeDeps {
  // One retry, one minute: a bot that cannot get an answer falls back to the built-in bot, so the table never waits long.
  return { dataKey, envKey, makeClient: (apiKey) => new Anthropic({ apiKey, timeout: 60_000, maxRetries: 1 }) };
}

type Db = Pick<Pool | PoolClient, 'query'>;

export function seal(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function open(key: Buffer, box: Buffer): string | null {
  try {
    const d = createDecipheriv('aes-256-gcm', key, box.subarray(0, 12));
    d.setAuthTag(box.subarray(12, 28));
    return Buffer.concat([d.update(box.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null; // sealed with another data key (BLACKOUT_DATA_KEY or the session key changed): enter the key again
  }
}

export interface KeyStatus { configured: boolean; source: 'saved' | 'env' | null; hint: string | null; unreadable: boolean }

export async function keyStatus(db: Db, deps: ClaudeDeps | undefined): Promise<KeyStatus> {
  const row = (await db.query<{ box: Buffer; hint: string }>('SELECT box, hint FROM app_secrets WHERE name = $1', [KEY_NAME])).rows[0];
  if (row && deps && open(deps.dataKey, row.box) !== null) return { configured: true, source: 'saved', hint: row.hint, unreadable: false };
  if (deps?.envKey) return { configured: true, source: 'env', hint: deps.envKey.slice(-4), unreadable: !!row };
  return { configured: false, source: null, hint: null, unreadable: !!row };
}

/** The key bots use: the saved one, else the environment's; null when there is none. */
export async function resolveKey(db: Db, deps: ClaudeDeps | undefined): Promise<string | null> {
  if (!deps) return null;
  const row = (await db.query<{ box: Buffer }>('SELECT box FROM app_secrets WHERE name = $1', [KEY_NAME])).rows[0];
  const saved = row ? open(deps.dataKey, row.box) : null;
  return saved ?? deps.envKey;
}

export async function saveKey(db: Db, deps: ClaudeDeps, apiKey: string, uid: string): Promise<void> {
  await db.query(
    `INSERT INTO app_secrets (name, box, hint, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (name) DO UPDATE SET box = EXCLUDED.box, hint = EXCLUDED.hint, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [KEY_NAME, seal(deps.dataKey, apiKey), apiKey.slice(-4), uid]);
}

export async function removeKey(db: Db): Promise<void> {
  await db.query('DELETE FROM app_secrets WHERE name = $1', [KEY_NAME]);
}

// ---------------------------------------------------------------- asking Claude

const SYSTEM = `You are playing Blackout, a turn-based team board game about computer networking. A network blackout has hit the country. You are either one of the players (field engineers bringing the network back) or the Game Master (who runs the outage and keeps things broken).

The board is a network of sites in four zones, from the outside in: internet edge, access, distribution, core. Every site is down and has faults to clear. Players start at the internet edge and can only fix sites they can reach: internet edge sites, or sites linked to one that is already back online. A site is back online when its faults reach 0. One site hides the Gem; players win by bringing it back online before the round cap, the Game Master wins by keeping it dark.

Players spend stars to play cards: fixes (queued now, resolved at the end of the round against the snags then in place), checks (reveal whether the Gem is on a site, or how bad its snags are), utility cards (colourless one-shot actions: draw cards, look at your top cards and reorder them, or give a teammate stars) and investments (stars next turn). A fix whose domain matches the site clears extra faults. Working towards the Gem quickly matters: checks help find it, and bringing sites back opens the path deeper.

The Game Master sees the queued fixes (not who sent them) and spends stars on snags (SNAG against fixes for some rounds), setbacks (weaken one queued fix), relapses (bring faults back) and investments. Keeping the Gem and the sites on the path to it dark matters most.

You choose from the numbered list of moves you are given, in the order to play them. Moves cost stars; once you are out of stars the rest are refused, so put the most important first. You can choose none. Also write one short, friendly line of table talk (at most 80 characters, no hidden information such as where the Gem is, no card names you have not played).`;

const MOVES_SCHEMA = {
  type: 'object',
  properties: {
    moves: { type: 'array', items: { type: 'string' }, description: 'Ids of the moves to play, in order.' },
    say: { type: 'string', description: 'One short line of table talk.' },
  },
  required: ['moves', 'say'],
  additionalProperties: false,
} as const;

const QUIZ_SCHEMA = {
  type: 'object',
  properties: { choice: { type: 'integer', enum: [0, 1, 2, 3] } },
  required: ['choice'],
  additionalProperties: false,
} as const;

async function ask(client: ClaudeLike, user: string, schema: Record<string, unknown>, system?: string, meter?: Meter): Promise<{ value: unknown; usage: Usage }> {
  const msg = await client.beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    // A refusal on this model is re-run on another model by the API itself, inside the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    // Game moves are quick decisions: low effort keeps turns fast and cheap.
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
    ...(system ? { system: [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }] } : {}),
    messages: [{ role: 'user', content: user }],
  });
  const u = (msg as unknown as { usage?: Partial<Record<string, number | null>> }).usage ?? {};
  const usage: Usage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
  meter?.(usage);
  if (msg.stop_reason === 'refusal') throw new Error('claude_refused');
  if (msg.stop_reason === 'max_tokens') throw new Error('claude_truncated');
  const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  return { value: JSON.parse(text), usage };
}

const clean = (s: string): string => s.replace(/[\p{Cf}\p{Cc}]/gu, '').replace(/\s+/g, ' ').trim();

/** Claude picks moves by id; unknown and repeated ids are dropped. `say` is '' when it is empty or not allowed in chat.
 *  `lessons` (players only) adds what people learned from their mistakes to the system prompt (src/server/lessons.ts);
 *  it changes every few hours at most, so the cached prompt stays warm. */
export async function chooseMoves(client: ClaudeLike, table: string, moves: Move[], meter?: Meter, lessons = ''): Promise<{ moves: Move[]; say: string; usage: Usage }> {
  const list = moves.map((m) => `${m.id}: ${m.text}`).join('\n');
  const { value, usage } = await ask(client, `${table}\n\nYour possible moves:\n${list}\n\nChoose your moves for this turn.`, MOVES_SCHEMA, SYSTEM + lessons, meter);
  const out = value as { moves?: unknown; say?: unknown };
  const byId = new Map(moves.map((m) => [m.id, m] as const));
  const chosen: Move[] = [];
  for (const id of Array.isArray(out.moves) ? out.moves : []) {
    const m = typeof id === 'string' ? byId.get(id) : undefined;
    if (m && !chosen.includes(m)) chosen.push(m);
    if (chosen.length >= 20) break;
  }
  let say = typeof out.say === 'string' ? clean(out.say).slice(0, 80) : '';
  if (say && textBlocked(say)) say = '';
  return { moves: chosen, say, usage };
}

/** Claude answers a quiz question; returns the option index it chose. */
export async function answerQuiz(client: ClaudeLike, text: string, options: readonly string[], meter?: Meter): Promise<{ choice: number; usage: Usage }> {
  const { value, usage } = await ask(client, `A computer networking quiz question. Pick the correct option.\n\n${text}\n\n${options.map((o, i) => `${i}: ${o}`).join('\n')}`, QUIZ_SCHEMA, undefined, meter);
  const n = (value as { choice?: unknown }).choice;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= options.length) throw new Error('claude_bad_answer');
  return { choice: n, usage };
}

/** A one-line call to check the key works. Returns the error kind, never the API's message. */
export async function testKey(client: ClaudeLike): Promise<{ ok: true } | { ok: false; error: 'key_rejected' | 'rate_limited' | 'unreachable' | 'claude_error' }> {
  try {
    await answerQuiz(client, 'Which of these tests whether a host answers on the network?', ['ping', 'grep', 'tar', 'gzip']);
    return { ok: true };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return { ok: false, error: 'key_rejected' };
    if (e instanceof Anthropic.RateLimitError) return { ok: false, error: 'rate_limited' };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, error: 'unreachable' };
    return { ok: false, error: 'claude_error' };
  }
}

// ---------------------------------------------------------------- budget (spec 22.4)

export interface Caps { gameCapMicro: number; monthCapMicro: number }
export type BudgetHit = 'game' | 'month';

export async function readCaps(db: Db): Promise<Caps> {
  const r = (await db.query<{ g: string; m: string }>('SELECT game_cap_micro::text g, month_cap_micro::text m FROM claude_budget WHERE id = 1')).rows[0];
  return r ? { gameCapMicro: Number(r.g), monthCapMicro: Number(r.m) } : { ...DEFAULT_CAPS };
}

/** Changes the caps and logs it in audit_log, in one transaction (pass a client inside tx()). */
export async function setCaps(c: PoolClient, uid: string, next: Caps): Promise<Caps> {
  const before = await readCaps(c);
  await c.query('UPDATE claude_budget SET game_cap_micro = $1, month_cap_micro = $2 WHERE id = 1', [next.gameCapMicro, next.monthCapMicro]);
  await c.query(`INSERT INTO audit_log (actor, action, subject_type, subject_id, detail) VALUES ($1, 'claude.budget.set', 'claude_budget', 'global', $2)`,
    [uid, JSON.stringify({ before, after: next })]);
  return next;
}

const MONTH_START = `(date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;

/** Checks both caps and reserves one call's estimated cost in one transaction serialised by an advisory lock, so two
 *  jobs cannot both slip under a cap. Returns the usage row id to settle, or which cap stopped it (and notes the hit). */
export async function reserveCall(pool: Pool, gameId: string): Promise<{ ok: true; id: string } | { ok: false; hit: BudgetHit }> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('claude_budget'))`);
    const r = (await c.query<{ g_spend: string; m_spend: string; gc: string; mc: string }>(
      `SELECT COALESCE((SELECT sum(cost_micro) FROM claude_usage WHERE game_id = $1), 0)::text g_spend,
              COALESCE((SELECT sum(cost_micro) FROM claude_usage WHERE at >= ${MONTH_START}), 0)::text m_spend,
              game_cap_micro::text gc, month_cap_micro::text mc FROM claude_budget WHERE id = 1`, [gameId])).rows[0]!;
    const hit: BudgetHit | null = Number(r.m_spend) + RESERVE_MICRO > Number(r.mc) ? 'month' : Number(r.g_spend) + RESERVE_MICRO > Number(r.gc) ? 'game' : null;
    if (hit) {
      await c.query('UPDATE claude_budget SET last_hit_at = now(), last_hit_kind = $1, last_hit_game = $2 WHERE id = 1', [hit, gameId]);
      await c.query('COMMIT');
      return { ok: false, hit };
    }
    const id = (await c.query<{ id: string }>('INSERT INTO claude_usage (game_id, cost_micro, pending) VALUES ($1, $2, true) RETURNING id::text', [gameId, RESERVE_MICRO])).rows[0]!.id;
    await c.query('COMMIT');
    return { ok: true, id };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

/** Replaces a reservation with what the call really used (nothing, when the API never answered). */
export async function settleCall(db: Db, id: string, usage: Usage | null): Promise<void> {
  const u = usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  await db.query(
    `UPDATE claude_usage SET pending = false, at = now(), input_tokens = $2, output_tokens = $3, cache_read_tokens = $4, cache_write_tokens = $5, cost_micro = $6 WHERE id = $1`,
    [id, u.input, u.output, u.cacheRead, u.cacheWrite, usage ? costMicro(usage) : 0]);
}

export interface BudgetReport {
  caps: Caps; priceUsdPerMtok: typeof PRICE_USD_PER_MTOK; usdToEur: number;
  monthSpendMicro: number; month: string;
  games: Array<{ gameId: string; spendMicro: number }>;
  lastHit: { at: string; kind: BudgetHit; gameId: string | null } | null;
}

export async function budgetReport(db: Db): Promise<BudgetReport> {
  const month = (await db.query<{ spend: string; m: string }>(`SELECT COALESCE(sum(cost_micro), 0)::text spend, to_char(${MONTH_START} AT TIME ZONE 'UTC', 'YYYY-MM') m FROM claude_usage WHERE at >= ${MONTH_START}`)).rows[0]!;
  const games = (await db.query<{ id: string; spend: string }>(
    `SELECT g.id, COALESCE(sum(u.cost_micro), 0)::text spend FROM games g LEFT JOIN claude_usage u ON u.game_id = g.id
     WHERE g.status IN ('active', 'paused') GROUP BY g.id ORDER BY spend DESC, g.id`)).rows;
  const hit = (await db.query<{ at: Date | null; kind: BudgetHit | null; game: string | null }>('SELECT last_hit_at at, last_hit_kind kind, last_hit_game game FROM claude_budget WHERE id = 1')).rows[0];
  return {
    caps: await readCaps(db), priceUsdPerMtok: PRICE_USD_PER_MTOK, usdToEur: USD_TO_EUR,
    monthSpendMicro: Number(month.spend), month: month.m,
    games: games.map((g) => ({ gameId: g.id, spendMicro: Number(g.spend) })),
    lastHit: hit?.at && hit.kind ? { at: hit.at.toISOString(), kind: hit.kind, gameId: hit.game } : null,
  };
}
