// Calls to the server. State-changing calls carry the CSRF token from /api/me.
let csrf = '';
export const setCsrf = (t: string): void => { csrf = t; };

export type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string; details?: string[] };

export async function api<T = Record<string, unknown>>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Result<T>> {
  const headers: Record<string, string> = {};
  if (method === 'POST') { headers['content-type'] = 'application/json'; headers['x-csrf-token'] = csrf; }
  try {
    const r = await fetch(path, { method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined, credentials: 'same-origin' });
    const text = await r.text();
    let j: unknown = null;
    try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (r.ok) return { ok: true, data: j as T };
    const e = (j as { error?: string } | null)?.error;
    const d = (j as { details?: unknown } | null)?.details;
    return { ok: false, status: r.status, error: typeof e === 'string' ? e : 'internal', ...(Array.isArray(d) ? { details: d.filter((x): x is string => typeof x === 'string') } : {}) };
  } catch {
    return { ok: false, status: 0, error: 'offline' };
  }
}

const TEXT: Record<string, string> = {
  offline: 'Cannot reach the server. Check your connection.',
  not_signed_in: 'Please sign in again.',
  forbidden: 'You are not allowed to do that.',
  not_found: 'That does not exist, or you do not have access to it.',
  invite_expired: 'This invite link has expired or has been used up.',
  upgrade_required: 'Upgrade needed: this game is for members only.',
  admin_viewed: 'You have looked at this game as an admin, so you cannot play in it.',
  gm_cannot_join: 'You are the Game Master of this game, so you cannot take a seat.',
  already_seated: 'You already have a seat in this game.',
  game_full: 'This game is full.',
  join_closed: 'This game has already started and no longer takes new players.',
  callsign_invalid: 'Callsigns are 3 to 16 letters or digits and must be suitable for a public table.',
  callsign_taken: 'That callsign is taken. Try another.',
  wrong_phase: 'You cannot do that right now.',
  not_your_turn: 'It is not your turn.',
  not_in_hand: 'That card is no longer in the hand.',
  not_enough_stars: 'Not enough stars.',
  unreachable: 'That site cannot be reached yet. Bring a linked site back online first, or use a Hop card to reach one link further.',
  hand_over_limit: 'Too many cards in hand. Release some first.',
  not_enough_players: 'At least two players must join first.',
  must_begin_turn: 'Begin your turn first (answer the quiz).',
  already_began: 'Your turn has already begun.',
  wrong_card_kind: 'That card cannot be used that way.',
  not_allowed: 'That is not allowed. To swap gear, pick one of the cards you have equipped. A Rollback works once per fix, and a Blind Spot needs a site that is still down.',
  slots_full: 'All three slots are taken. Choose a card to replace.',
  off_colour: 'Your hero cannot use gear of that colour.',
  active_used: 'Your hero power is already used this turn.',
  bad_target: 'That power needs a different target.',
  unknown_recipe: 'Those cards do not make a recipe.',
  unknown_target: 'Unknown target.',
  content_changed: 'The game content changed since this game began.',
  chat_blocked: 'That message is not allowed.',
  rate_limited: 'Slow down a little.',
  too_many_requests: 'Slow down a little.',
  too_many_bots: 'More bots than seats. Add seats or remove bots.',
  no_claude_key: 'Claude needs an API key first: an admin adds it in the All games tab.',
  bad_key: 'That does not look like an Anthropic API key.',
  not_a_bot: 'Only bots can be removed.',
  game_ended: 'This game has ended.',
  bad_hero: 'Pick a hero first.',
  bad_gm_hero: 'Pick a Game Master hero.',
  bad_body: 'Those values are not allowed. Check the form.',
  deck_invalid: 'That deck is not legal.',
  deck_too_small: 'That deck has too few cards at this difficulty. Pick an easier level or another deck.',
  not_owned: 'You do not own all of those cards (or that hero) yet.',
  starter_deck: 'Starter decks cannot be changed or deleted. Copy it into a new deck instead.',
  too_many_decks: 'You have the most decks allowed on this side (20). Delete one first.',
  not_enough_points: 'Not enough points for a pack yet.',
  pack_unavailable: 'That pack cannot be opened.',
  no_free_slot: 'No free hero slot yet.',
  gm_side_not_allowed: 'Game Master gifts only go to coaches and admins.',
  not_gm_eligible: 'Only admins and coaches can be Game Master.',
  already_gm: 'That person is already the Game Master of this game.',
  seated: 'That person has a seat in this game, so they cannot be its Game Master.',
  no_recipients: 'Nobody there to receive the gift.',
};
const DECK_ERR: Record<string, string> = {
  deck_size: 'A deck holds 30 to 40 cards.',
  too_many_copies: 'At most 3 copies of one card.',
  recipe_result: 'Recipe results cannot be in a deck.',
  wrong_side: 'A card is for the other side.',
  unknown_card: 'A card is unknown.',
  deck_too_small: 'Too few cards at this difficulty.',
  too_many_rares: 'At most 10 rare cards.',
  too_many_ultras: 'At most 1 ultra card.',
  unknown_hero: 'Pick a hero for this deck.',
  off_colour: 'A card is not in the hero’s colours.',
  hero_in_deck: 'A hero cannot be a card.',
};
export const deckErrText = (code: string): string => DECK_ERR[code] ?? code;
export const errText = (code: string): string => TEXT[code] ?? 'Something went wrong. Try again.';
/** The message for a failed call; a refused deck lists what is wrong with it. */
export const errMsg = (r: { error: string; details?: string[] }): string =>
  r.error === 'deck_invalid' && r.details?.length ? `${errText(r.error)} ${r.details.map(deckErrText).join(' ')}` : errText(r.error);

/** Claude budget (admins): spend and caps, in micro-euro. */
export interface ClaudeBudget {
  caps: { gameCapMicro: number; monthCapMicro: number };
  monthSpendMicro: number; month: string;
  games: Array<{ gameId: string; spendMicro: number }>;
  lastHit: { at: string; kind: 'game' | 'month'; gameId: string | null } | null;
}
export const eur = (micro: number): string => `€${(micro / 1_000_000).toFixed(2)}`;
export const getClaudeBudget = (): Promise<Result<ClaudeBudget>> => api<ClaudeBudget>('GET', '/api/admin/claude/budget');
export const setClaudeCaps = (caps: { gameCapMicro: number; monthCapMicro: number }): Promise<Result<ClaudeBudget>> => api<ClaudeBudget>('POST', '/api/admin/claude/budget', caps);
