// The player brain learns from people. Not from their best plays: from the habits they changed after a mistake.
// For each pattern, a player who first made mistake A and later switched to fix B is an "improver"; the lesson compares
// how A went for improvers (before the switch) with how B went for them (after it). A lesson only counts once enough
// different people made the same switch and it paid off. Pure: the server feeds it anonymised histories (src/server/lessons.ts).
import type { GameEvent } from './events.ts';

/** One fix a person's seat made, as it resolved. */
export interface FixRecord {
  /** The asset's good match matched the card's domain (the domain bonus applied). */
  goodMatch: boolean;
  hit: boolean;
  damage: number;
  /** A player had revealed the target's snag (check) earlier in that game. */
  scouted: boolean;
}

/** One game a person played in a player seat. */
export interface GameRecord {
  /** This seat used a Gem check in the first two rounds. */
  gemCheckEarly: boolean;
  won: boolean;
}

/** One person's history, oldest game first. Carries no id: the caller keys it and drops the key. */
export interface PlayerHistory { fixes: FixRecord[]; games: GameRecord[] }

type Side = 'a' | 'b' | null;
interface PatternDef<R> {
  id: string;
  /** The better habit, said as advice to a player. */
  advice: string;
  mistake: string;
  unit: 'damage' | 'rate';
  /** What the value measures, for the admin list and the lesson line. */
  measure: string;
  side(r: R): Side;
  value(r: R): number;
}

const FIX_PATTERNS: PatternDef<FixRecord>[] = [
  {
    id: 'match-domain',
    advice: 'Repair a site with a card of its own domain (the good-match bonus)',
    mistake: 'using an off-domain card',
    unit: 'damage', measure: 'faults cleared per card',
    side: (r) => (r.goodMatch ? 'b' : 'a'),
    value: (r) => r.damage,
  },
  {
    id: 'scout-first',
    advice: 'Diagnose a site\'s snags before committing cards to it',
    mistake: 'working on sites blind',
    unit: 'rate', measure: 'success rate',
    side: (r) => (r.scouted ? 'b' : 'a'),
    value: (r) => (r.hit ? 1 : 0),
  },
];

const GAME_PATTERNS: PatternDef<GameRecord>[] = [
  {
    id: 'gem-check-early',
    advice: 'Look for the Gem with check cards in the first two rounds',
    mistake: 'pushing in without looking for the Gem',
    unit: 'rate', measure: 'win rate',
    side: (r) => (r.gemCheckEarly ? 'b' : 'a'),
    value: (r) => (r.won ? 1 : 0),
  },
];

/** A lesson needs this many different improvers, and this many plays on each side, before the brain uses it. */
export const MIN_IMPROVERS = 3;
export const MIN_SAMPLES = 8;

export interface Lesson {
  pattern: string;
  advice: string;
  mistake: string;
  measure: string;
  /** People who made the mistake at least once. */
  madeMistake: number;
  /** Of those, people who later switched to the fix. */
  improvers: number;
  /** Plays counted on each side (improvers only). */
  samplesBefore: number;
  samplesAfter: number;
  /** Mean value of the mistake before the switch, and of the fix after it (improvers only). */
  before: number;
  after: number;
  /** Enough improvers and plays, and the fix did better: the brain uses it. */
  validated: boolean;
  /** One line for the player brain's prompt. */
  line: string;
}

const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((s, x) => s + x, 0) / xs.length);
const fmt = (unit: PatternDef<unknown>['unit'], v: number): string => (unit === 'rate' ? `${Math.round(v * 100)}%` : v.toFixed(1));

function distil<R>(p: PatternDef<R>, histories: R[][]): Lesson {
  let madeMistake = 0;
  const before: number[] = [];
  const after: number[] = [];
  let improvers = 0;
  for (const recs of histories) {
    const firstA = recs.findIndex((r) => p.side(r) === 'a');
    if (firstA < 0) continue; // never made the mistake: a good habit from the start teaches nothing here
    madeMistake++;
    const firstB = recs.findIndex((r, i) => i > firstA && p.side(r) === 'b');
    if (firstB < 0) continue; // still making it
    improvers++;
    for (let i = 0; i < firstB; i++) if (p.side(recs[i]!) === 'a') before.push(p.value(recs[i]!));
    for (let i = firstB; i < recs.length; i++) if (p.side(recs[i]!) === 'b') after.push(p.value(recs[i]!));
  }
  const b = mean(before);
  const a = mean(after);
  const validated = improvers >= MIN_IMPROVERS && before.length >= MIN_SAMPLES && after.length >= MIN_SAMPLES && a > b;
  return {
    pattern: p.id, advice: p.advice, mistake: p.mistake, measure: p.measure,
    madeMistake, improvers, samplesBefore: before.length, samplesAfter: after.length, before: b, after: a, validated,
    line: `${p.advice}. ${improvers} people stopped ${p.mistake} and their ${p.measure} went from ${fmt(p.unit, b)} to ${fmt(p.unit, a)}.`,
  };
}

/** Every pattern's lesson from these histories, the validated ones first (biggest gain first). */
export function mineLessons(histories: PlayerHistory[]): Lesson[] {
  const out = [
    ...FIX_PATTERNS.map((p) => distil(p, histories.map((h) => h.fixes))),
    ...GAME_PATTERNS.map((p) => distil(p, histories.map((h) => h.games))),
  ];
  const gain = (l: Lesson): number => (l.before > 0 ? l.after / l.before : l.after + 1);
  return out.sort((x, y) => Number(y.validated) - Number(x.validated) || gain(y) - gain(x));
}

/** The prompt block for the player brain: the validated lessons only, '' when there are none. */
export function lessonsPrompt(lessons: Pick<Lesson, 'validated' | 'line'>[]): string {
  const lines = lessons.filter((l) => l.validated).map((l) => `- ${l.line}`);
  if (lines.length === 0) return '';
  return `\n\nLessons from people on this server: habits people changed after a mistake, and what the change gained them. Weigh them when you choose.\n${lines.join('\n')}`;
}

/** One game's records for each of the given (person-held) seats, from its raw events in order. */
export function recordsFromEvents(events: GameEvent[], seats: number[], winner: 'players' | 'gm' | null): Map<number, { fixes: FixRecord[]; game: GameRecord }> {
  const out = new Map<number, { fixes: FixRecord[]; game: GameRecord }>();
  for (const seat of seats) out.set(seat, { fixes: [], game: { gemCheckEarly: false, won: winner === 'players' } });
  const scouted = new Set<string>();
  let round = 1;
  for (const e of events) {
    if (e.type === 'gmTurnEnded') round++;
    else if (e.type === 'checkUsed') {
      if (e.players.result.snagPower !== undefined) scouted.add(e.players.target);
      const rec = out.get(e.players.seat);
      if (rec && e.players.result.gem !== undefined && round <= 2) rec.game.gemCheckEarly = true;
    } else if (e.type === 'fixResolved') {
      const rec = out.get(e.players.seat);
      if (rec) rec.fixes.push({ goodMatch: e.all.goodMatch, hit: e.all.hit, damage: e.all.damage, scouted: scouted.has(e.all.target) });
    }
  }
  return out;
}
