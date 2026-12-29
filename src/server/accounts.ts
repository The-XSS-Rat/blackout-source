// Accounts are keyed by sha256(sub). No e-mail, no name, no IP (spec §13). Callsigns: spec §2.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

export const uidOf = (sub: string): string => createHash('sha256').update(sub).digest('hex');

/** Substring matches (after normalisation) and exact matches (short words that would otherwise hit innocent names). */
export const RESERVED_SUBSTRINGS = ['admin', 'wesley', 'xssrat', 'moderator', 'staff', 'system', 'blackout', 'gamemaster'] as const;
export const RESERVED_EXACT = ['gm', 'bot', 'auto'] as const;

const parseList = (text: string): string[] => text.split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#'));
let blocklist: string[] | null = null;
function loadBlocklist(): string[] {
  if (blocklist) return blocklist;
  const inlined = (globalThis as { __BLACKOUT_BLOCKLIST__?: string }).__BLACKOUT_BLOCKLIST__;
  blocklist = parseList(inlined ?? readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'content', 'blocklist.txt'), 'utf8'));
  return blocklist;
}
let inword: string[] | null = null;
/** Terms refused anywhere inside a chat word ("motherfucker"). Only terms that essentially never occur in innocent words. */
function loadInword(): string[] {
  if (inword) return inword;
  const inlined = (globalThis as { __BLACKOUT_BLOCKLIST_INWORD__?: string }).__BLACKOUT_BLOCKLIST_INWORD__;
  inword = parseList(inlined ?? readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'content', 'blocklist-inword.txt'), 'utf8'));
  return inword;
}

/** Known limit: substring matching refuses innocent names that contain a blocked word (Scunthorpe problem). */
export function callsignValid(raw: unknown, opts: { allowReserved?: boolean } = {}): raw is string {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{3,16}$/.test(raw)) return false;
  const vs = variants(raw);
  // Staff (realm role admin) may take reserved names such as their own; everyone else may not.
  if (!opts.allowReserved) {
    if (vs.some((v) => (RESERVED_EXACT as readonly string[]).includes(v))) return false;
    if (vs.some((v) => RESERVED_SUBSTRINGS.some((w) => v.includes(w)))) return false;
  }
  const bl = loadBlocklist();
  return !vs.some((v) => bl.some((w) => v.includes(w)));
}

/** Undo look-alike digits. Two variants because 1 may stand for i or l. */
function leetVariants(base: string): string[] {
  const map = (one: string) => base.replace(/[013457]/g, (d) => ({ '0': 'o', '1': one, '3': 'e', '4': 'a', '5': 's', '7': 't' } as Record<string, string>)[d]!);
  return [map('i'), map('l')];
}

/** Callsign form: lower-case, punctuation, spaces, format characters and controls dropped, then look-alike digits undone. */
function variants(raw: string): string[] {
  return leetVariants(raw.toLowerCase().replace(/[\p{P}\p{Z}\p{Cf}\p{Cc}\s]/gu, ''));
}

/** Free text (chat, bot table talk): true when a blocklist term starts a word. A word is a run of characters between spaces and
 *  punctuation, after dropping format characters and controls. Spelled-out gaps still match ("f.u.c.k", "f u c k", "fu ck"): adjacent
 *  pieces are joined while one of the two is 1 or 2 characters long. Block list terms are matched at word starts only, so "this hit",
 *  "class assignment" and "Scunthorpe" pass, while "fucking" and "sh1t" are refused. A second short list (blocklist-inword.txt) is matched
 *  anywhere in a word, which catches compounds ("motherfucker", "bullshit"). */
export function textBlocked(raw: string): boolean {
  const bl = loadBlocklist(), iw = loadInword();
  const toks = raw.toLowerCase().replace(/[\p{Cf}\p{Cc}]/gu, '').split(/[\p{P}\p{Z}\s]+/u).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    let word = '';
    for (let j = i; j < toks.length; j++) {
      if (j > i && toks[j - 1]!.length > 2 && toks[j]!.length > 2) break;
      word += toks[j]!;
      if (leetVariants(word).some((v) => bl.some((w) => v.startsWith(w)) || iw.some((w) => v.includes(w)))) return true;
    }
  }
  return false;
}

/** First sign-in and every sign-in, one idempotent statement (two callbacks may race). Returns the current session epoch. */
export async function upsertAccount(pool: Pool, uid: string, roles: string[]): Promise<number> {
  const r = await pool.query<{ session_epoch: number }>(
    `INSERT INTO accounts (uid, roles, roles_at) VALUES ($1, $2, now())
     ON CONFLICT (uid) DO UPDATE SET roles = EXCLUDED.roles, roles_at = EXCLUDED.roles_at
     RETURNING session_epoch`, [uid, roles]);
  return r.rows[0]!.session_epoch;
}

export async function getCallsign(pool: Pool, uid: string): Promise<string | null> {
  const r = await pool.query<{ callsign: string | null }>('SELECT callsign FROM accounts WHERE uid = $1', [uid]);
  return r.rows[0]?.callsign ?? null;
}

/** 'missing' when no account row was updated: callers fail closed. With `lockedWhileSeated`, the seat check and the update run in one
 *  transaction under a row lock on the account ('locked' when seated in an active or paused game). Joining a game takes a FOR SHARE
 *  lock on the same row before inserting the seat (see games.ts), so a join and a rename cannot interleave. */
export async function setCallsign(pool: Pool, uid: string, callsign: string, opts: { lockedWhileSeated?: boolean } = {}): Promise<'ok' | 'taken' | 'missing' | 'locked'> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (opts.lockedWhileSeated) {
      if (((await c.query('SELECT 1 FROM accounts WHERE uid = $1 FOR UPDATE', [uid])).rowCount ?? 0) === 0) { await c.query('ROLLBACK'); return 'missing'; }
      const seated = await c.query("SELECT 1 FROM seats s JOIN games g ON g.id = s.game_id WHERE s.uid = $1 AND g.status IN ('active', 'paused') LIMIT 1", [uid]);
      if ((seated.rowCount ?? 0) > 0) { await c.query('ROLLBACK'); return 'locked'; }
    }
    const r = await c.query('UPDATE accounts SET callsign = $2 WHERE uid = $1', [uid, callsign]);
    await c.query('COMMIT');
    return r.rowCount === 1 ? 'ok' : 'missing';
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    if ((e as { code?: string }).code === '23505') return 'taken';
    throw e;
  } finally { c.release(); }
}
