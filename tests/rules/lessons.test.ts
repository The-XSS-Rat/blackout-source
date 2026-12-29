// The player brain learns from people's fixes (mistake A, then fix B), not from their best plays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lessonsPrompt, MIN_IMPROVERS, mineLessons, recordsFromEvents } from '../../src/rules/lessons.ts';
import type { FixRecord, PlayerHistory } from '../../src/rules/lessons.ts';
import type { GameEvent } from '../../src/rules/events.ts';

const fix = (goodMatch: boolean, damage: number, scouted = false): FixRecord => ({ goodMatch, hit: damage > 0, damage, scouted });
const person = (fixes: FixRecord[]): PlayerHistory => ({ fixes, games: [] });
const byId = (h: PlayerHistory[], id: string) => mineLessons(h).find((l) => l.pattern === id)!;

test('an improver: off-domain fixes first, then a switch to matching ones; the lesson compares before and after', () => {
  const improver = () => person([fix(false, 1), fix(false, 0), fix(false, 2), fix(true, 4), fix(false, 3), fix(true, 5), fix(true, 3)]);
  const l = byId([improver(), improver(), improver()], 'match-domain');
  assert.equal(l.improvers, 3);
  assert.equal(l.madeMistake, 3);
  // before: only the off-domain fixes before the first switch (1, 0, 2); after: the matching ones from the switch on (4, 5, 3)
  assert.deepEqual([l.samplesBefore, l.samplesAfter], [9, 9]);
  assert.equal(l.before, 1);
  assert.equal(l.after, 4);
  assert.ok(l.validated);
  assert.match(l.line, /went from 1\.0 to 4\.0/);
});

test('good plays from the start teach nothing; people who never switch count as mistakes only', () => {
  const alwaysGood = person(Array.from({ length: 10 }, () => fix(true, 6)));
  const stuck = person(Array.from({ length: 10 }, () => fix(false, 1)));
  const l = byId([alwaysGood, alwaysGood, stuck, stuck], 'match-domain');
  assert.deepEqual([l.madeMistake, l.improvers, l.samplesBefore, l.samplesAfter], [2, 0, 0, 0]);
  assert.equal(l.validated, false);
});

test('a lesson needs enough different improvers, enough plays, and a real gain', () => {
  const few = Array.from({ length: MIN_IMPROVERS - 1 }, () => person([fix(false, 1), fix(false, 1), fix(false, 1), fix(false, 1), fix(false, 1), fix(true, 5), fix(true, 5), fix(true, 5), fix(true, 5), fix(true, 5)]));
  assert.equal(byId(few, 'match-domain').validated, false, 'too few people');
  const worse = Array.from({ length: 4 }, () => person([fix(false, 5), fix(false, 5), fix(false, 5), fix(true, 1), fix(true, 1), fix(true, 1)]));
  assert.equal(byId(worse, 'match-domain').validated, false, 'the fix did not pay');
  assert.equal(lessonsPrompt(mineLessons(worse)), '');
});

test('the prompt block lists validated lessons only', () => {
  const text = lessonsPrompt([{ validated: true, line: 'Do B.' }, { validated: false, line: 'Maybe C.' }]);
  assert.match(text, /Lessons from people on this server/);
  assert.match(text, /- Do B\./);
  assert.doesNotMatch(text, /Maybe C/);
});

test('records from raw events: per person-held seat, scouting by any player, early Gem check, the team result', () => {
  let seq = 1;
  const resolved = (seat: number, target: string, goodMatch: boolean, damage: number): GameEvent => ({
    seq: seq++, type: 'fixResolved',
    all: { target, card: 'c', rolls: { bonus: 0, fixPower: 50, snagPower: 20, d100: 10 }, crit: false, goodMatch, hitChance: 60, hit: damage > 0, damage, why: '', bonus: { fixPower: 0, dmg: 0 } },
    players: { seat, qid: `q${seq}`, mods: [], fired: [], rolledBack: false },
  });
  const events: GameEvent[] = [
    resolved(0, 'web1', false, 0),
    { seq: seq++, type: 'checkUsed', players: { seat: 1, target: 'web1', result: { snagPower: [10, 20] } } },
    { seq: seq++, type: 'checkUsed', players: { seat: 0, target: 'db1', result: { gem: false } } },
    resolved(0, 'web1', true, 4),
    resolved(2, 'web1', true, 3), // a bot seat: not asked for
    { seq: seq++, type: 'gmTurnEnded', all: { rotation: 1 } },
    { seq: seq++, type: 'gmTurnEnded', all: { rotation: 2 } },
    { seq: seq++, type: 'checkUsed', players: { seat: 1, target: 'db1', result: { gem: true } } }, // round 3: too late
  ];
  const recs = recordsFromEvents(events, [0, 1], 'players');
  assert.deepEqual(recs.get(0)!.fixes, [fix(false, 0, false), fix(true, 4, true)]);
  assert.deepEqual(recs.get(0)!.game, { gemCheckEarly: true, won: true });
  assert.deepEqual(recs.get(1)!.game, { gemCheckEarly: false, won: true });
  assert.equal(recs.has(2), false);
});
