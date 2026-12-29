import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import type { Viewer } from '../../src/rules/views.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const content = testContent();
const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });
const gmV: Viewer = { kind: 'gm' };
const adminV: Viewer = { kind: 'admin' };
const pV = (seat: number): Viewer => ({ kind: 'player', seat });

function step(s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, content, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;

function lobby(players: number): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, content);
  for (let i = 0; i < players; i++) s = step(s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  return s;
}
function started(players: number): GameState { return step(lobby(players), GM, { t: 'start' }, 7); }

// Mid player turn: the current seat has queued a fix and used check; two other seats have a trade offer.
function midTurn(): GameState {
  let s = structuredClone(started(3));
  const me = cur(s);
  const [a, b] = [0, 1, 2].filter((x) => x !== me) as [number, number];
  s = step(s, P(me), { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  s.seats[me]!.hand = [card('p901', 'synthetic-monitor'), card('p902', 'topology-discovery'), card('p903', 'change-the-channel')];
  s.seats[a]!.hand = [card('p911', 'load-balancer-rebalance')];
  s.seats[b]!.hand = [card('p921', 'bgp-traffic-engineering')];
  s = step(s, P(me), { t: 'queueFix', iid: 'p901', target: 'portal' }, 11);
  const gem = s.assets.find((x) => x.gem)!.id;
  s = step(s, P(me), { t: 'check', iid: 'p902', target: gem }, 12);
  s = step(s, P(a), { t: 'proposeTrade', to: b, give: ['p911'], take: ['p921'] }, 13);
  return s;
}
// Finishes the player turns (empty hands) so the GM turn starts with the queue intact.
function toGmTurn(s0: GameState): GameState {
  let s = s0;
  while (s.phase === 'player_turn') {
    if (!s.seats[cur(s)]!.began) s = step(s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
    s = structuredClone(s);
    s.seats[cur(s)]!.hand = [];
    s = step(s, P(cur(s)), { t: 'endTurn' });
  }
  return s;
}
function afterResolution(): GameState {
  let s = structuredClone(toGmTurn(midTurn()));
  s.gm.hand = [card('g901', 'broadcast-storm'), card('g902', 'shut-down-ports')];
  s = step(s, GM, { t: 'gmSnag', iid: 'g901', target: 'portal' }, 21);
  return step(s, GM, { t: 'gmEndTurn' }, 22);
}
function ended(): GameState {
  let s = structuredClone(toGmTurn(midTurn()));
  s.gm.hand = [card('g903', 'broadcast-storm')];
  return step(s, { kind: 'admin' }, { t: 'endGame' }, 23);
}

const states = (): Array<[string, GameState]> => [
  ['lobby', lobby(3)],
  ['started', started(3)],
  ['mid player turn', midTurn()],
  ['gm turn', toGmTurn(midTurn())],
  ['after resolution', afterResolution()],
];

test('GM view leaks nothing (lobby, mid turn, gm turn, after resolution)', () => {
  for (const [name, s] of states()) {
    for (const v of [gmV, adminV]) {
      const view = viewFor(s, v);
      const json = JSON.stringify(view);
      assert.doesNotMatch(json, /"p\d+"/, `${name}: player iid in ${v.kind} view`);
      assert.ok(!('trades' in view), `${name}: trades key`);
      assert.ok(!json.includes('"trades"'), `${name}: trades string`);
      assert.ok(!json.includes('p901') && !json.includes('p911') && !json.includes('p921'), `${name}: leaked card iid`);
      if (v.kind === 'gm') {
        assert.ok(!json.includes('"hand"'), `${name}: hands`);
        for (const row of view.queue) {
          assert.ok(!('seat' in row), `${name}: seat in queue row`);
          assert.ok(!('iid' in row.card), `${name}: iid in queue card`);
        }
        // Every GM-view event comes from an event with an all/gm part, carries only keys from those parts,
        // and is numbered by its position in the GM's own list.
        const source = s.events.filter((e) => e.all !== undefined || e.gm !== undefined);
        assert.equal(view.events.length, source.length, `${name}: GM event count`);
        view.events.forEach((e, i) => {
          const allowed = new Set([...Object.keys(source[i]!.all ?? {}), ...Object.keys(source[i]!.gm ?? {})]);
          assert.equal(e.type, source[i]!.type);
          assert.equal(e.seq, i + 1, `${name}: seq is the position in the viewer's list`);
          for (const k of Object.keys(e.data)) assert.ok(allowed.has(k), `${name}: ${e.type} key ${k} is not from an all/gm part`);
        });
        assert.ok(!view.events.some((e) => e.type === 'checkUsed' || e.type === 'fixQueued'), `${name}: hidden event type`);
        assert.equal(view.me, undefined);
      }
    }
  }
});

test('GM sees no queue during player turns, then the queue in gmQueueOrder without seats', () => {
  const mid = midTurn();
  assert.equal(mid.queue.length, 1);
  assert.deepEqual(viewFor(mid, gmV).queue, []);
  const s = structuredClone(toGmTurn(midTurn()));
  s.queue.push({ qid: 'aaaa0001', seat: 0, card: card('p950', 'load-balancer-rebalance'), target: 'api', mods: [] });
  s.queue.push({ qid: 'bbbb0002', seat: 1, card: card('p951', 'change-the-channel'), target: 'mail', mods: [] });
  s.gmQueueOrder = ['bbbb0002', s.queue[0]!.qid, 'aaaa0001'];
  const q = viewFor(s, gmV).queue;
  assert.deepEqual(q.map((r) => r.qid), s.gmQueueOrder);
  assert.notDeepEqual(q.map((r) => r.qid), s.queue.map((r) => r.qid));
  assert.deepEqual(q[0], { qid: 'bbbb0002', card: { defId: 'change-the-channel' }, target: 'mail', mods: [] });
});

test('players see all hands, queue seats, trades and no gm hand; gem hidden until check or end', () => {
  const s = midTurn();
  const me = cur(s);
  const v = viewFor(s, pV(me));
  assert.deepEqual(v.me, { seat: me, began: true, activeUsed: false, bonusStars: 0 });
  assert.equal(v.seats.length, 3);
  for (const seat of v.seats) assert.deepEqual(seat.hand, s.seats[seat.seat]!.hand);
  assert.equal(v.queue.length, 1);
  assert.equal(v.queue[0]!.seat, me);
  assert.deepEqual(v.queue[0]!.card, { defId: 'synthetic-monitor', iid: 'p901' });
  assert.equal(v.trades?.length, 1);
  assert.equal(v.gmHand, undefined);
  assert.equal(v.gmStars, undefined);
  assert.ok(v.assets.every((a) => !('gem' in a) || a.gem === undefined));
  assert.ok(!JSON.stringify(v).includes('g90'));
  assert.ok(v.events.some((e) => e.type === 'fixQueued'));
});

test('players see check results but never the gem flag before the end', () => {
  const s = midTurn();
  const gem = s.assets.find((a) => a.gem)!.id;
  const v = viewFor(s, pV(0));
  assert.deepEqual(v.assets.find((a) => a.id === gem)!.check, { gem: true });
  for (const a of v.assets) assert.ok(!('gem' in a));
  const fresh = viewFor(started(3), pV(0));
  assert.ok(fresh.assets.every((a) => a.check === undefined && !('gem' in a)));
});

test('GM sees the gem, its hand and stars; admin does not see the gm hand', () => {
  const s = structuredClone(toGmTurn(midTurn()));
  s.gm.hand = [card('g901', 'broadcast-storm')];
  const g = viewFor(s, gmV);
  assert.deepEqual(g.assets.filter((a) => a.gem).map((a) => a.id), s.assets.filter((a) => a.gem).map((a) => a.id));
  assert.deepEqual(g.gmHand, [card('g901', 'broadcast-storm')]);
  assert.equal(g.gmStars, s.gm.stars);
  const ad = viewFor(s, adminV);
  assert.equal(ad.gmHand, undefined);
  assert.equal(ad.gmStars, undefined);
});

test('GM plays are public: players see gm snag events', () => {
  const s = afterResolution();
  assert.ok(s.events.some((e) => e.type === 'snagPlaced'));
  assert.ok(viewFor(s, pV(0)).events.some((e) => e.type === 'snagPlaced'));
  assert.ok(viewFor(s, gmV).events.some((e) => e.type === 'snagPlaced'));
});

test('events: players merge all+players, gm all+gm; events with no part for the viewer are dropped', () => {
  const s = midTurn();
  const p = viewFor(s, pV(0)).events;
  const g = viewFor(s, gmV).events;
  const check = p.find((e) => e.type === 'checkUsed')!;
  assert.ok('result' in check.data && 'seat' in check.data);
  assert.ok(!g.some((e) => e.type === 'fixQueued' || e.type === 'checkUsed'));
  assert.ok(!viewFor(s, adminV).events.some((e) => e.type === 'checkUsed'));
  const began = p.find((e) => e.type === 'turnBegan')!;
  assert.ok('drew' in began.data);
  assert.deepEqual(Object.keys(g.find((e) => e.type === 'turnBegan')!.data), ['seat']);
});

test('admin sees who queued, never hands or trades', () => {
  const s = toGmTurn(midTurn());
  const v = viewFor(s, adminV);
  assert.equal(v.queue.length, 1);
  assert.equal(v.queue[0]!.seat, s.queue[0]!.seat);
  assert.ok(!v.queue[0]!.card.iid);
  for (const seat of v.seats) assert.ok(!('hand' in seat));
  assert.ok(!('trades' in v));
  assert.doesNotMatch(JSON.stringify(v), /"p\d+"/);
});

test('admin never sees hands or trades even after the end', () => {
  const s = ended();
  assert.equal(s.phase, 'ended');
  const v = viewFor(s, adminV);
  for (const seat of v.seats) assert.ok(!('hand' in seat));
  assert.ok(!('trades' in v));
  assert.ok(v.assets.some((a) => a.gem === true));
  assert.doesNotMatch(JSON.stringify(v), /"p\d+"/);
});

test('end reveals hands and gem to players and the GM', () => {
  const s = structuredClone(ended());
  s.seats[0]!.hand = [card('p777', 'synthetic-monitor')];
  s.queue = [{ qid: 'cccc0003', seat: 2, card: card('p778', 'load-balancer-rebalance'), target: 'api', mods: [] }];
  s.gmQueueOrder = ['cccc0003'];
  for (const v of [pV(1), gmV]) {
    const view = viewFor(s, v);
    assert.deepEqual(view.seats[0]!.hand, [card('p777', 'synthetic-monitor')]);
    assert.ok(view.assets.some((a) => a.gem === true));
    assert.equal(view.queue[0]!.seat, 2);
    assert.deepEqual(view.queue[0]!.card, { defId: 'load-balancer-rebalance', iid: 'p778' });
    assert.ok(!('trades' in view) || v.kind === 'player');
    assert.equal(view.winner, s.winner);
  }
  const gEvents = viewFor(s, gmV).events;
  assert.ok(gEvents.some((e) => e.type === 'fixQueued'), 'GM gets every event part at the end');
  const fix = gEvents.find((e) => e.type === 'checkUsed')!;
  assert.ok('result' in fix.data);
  assert.equal(gEvents[gEvents.length - 1]!.seq, gEvents.length);
});

test('turnSeat is the current seat during player turns only', () => {
  const s = midTurn();
  assert.equal(viewFor(s, gmV).turnSeat, cur(s));
  assert.equal(viewFor(toGmTurn(midTurn()), pV(0)).turnSeat, null);
});

test('viewFor does not mutate the state', () => {
  const s = midTurn();
  const before = JSON.stringify(s);
  for (const v of [gmV, adminV, pV(0)]) viewFor(s, v);
  assert.equal(JSON.stringify(s), before);
});

test('GM view hides seat stars during the game and reveals them at the end', () => {
  for (const s of [midTurn(), toGmTurn(midTurn()), afterResolution()]) {
    for (const seat of viewFor(s, gmV).seats) assert.ok(!('stars' in seat), 'stars leaked to GM');
    for (const seat of viewFor(s, adminV).seats) assert.equal(typeof seat.stars, 'number');
    for (const seat of viewFor(s, pV(0)).seats) assert.equal(typeof seat.stars, 'number');
  }
  const e = ended();
  for (const seat of viewFor(e, gmV).seats) assert.equal(typeof seat.stars, 'number');
});

test('end reveal gives players the gm hand too; before the end they get none', () => {
  const e = structuredClone(ended());
  e.gm.hand = [card('g555', 'broadcast-storm')];
  assert.deepEqual(viewFor(e, pV(1)).gmHand, [card('g555', 'broadcast-storm')]);
  assert.equal(viewFor(afterResolution(), pV(1)).gmHand, undefined);
  assert.equal(viewFor(e, adminV).gmHand, undefined);
});

test('seq is the position in the viewer\'s own list for every viewer', () => {
  const s = afterResolution();
  for (const v of [gmV, adminV, pV(0)]) {
    viewFor(s, v).events.forEach((e, i) => assert.equal(e.seq, i + 1));
  }
  const g = viewFor(midTurn(), gmV).events;
  assert.deepEqual(g.map((e) => e.seq), g.map((_, i) => i + 1));
});

test('checkTargets: GM and admin only, only in gm_turn, distinct and sorted; no check events', () => {
  const s = structuredClone(toGmTurn(midTurn()));
  assert.ok(s.checkThisRotation.length === 1);
  s.checkThisRotation = ['mail', 'api', 'mail'];
  for (const v of [gmV, adminV]) {
    assert.deepEqual(viewFor(s, v).checkTargets, ['api', 'mail']);
    assert.equal(viewFor(midTurn(), v).checkTargets, undefined);
    assert.equal(viewFor(afterResolution(), v).checkTargets, undefined);
  }
  assert.equal(viewFor(s, pV(0)).checkTargets, undefined);
});

// Property: a hidden player action must not change anything the GM can see before gm_turn, nor
// anything but the queue and checkTargets at gm_turn.
type Setup = { hands: (me: number, a: number, b: number) => Record<number, CardInstance[]>; act: (s: GameState, me: number, a: number, b: number) => GameState };
const HIDDEN: Record<string, Setup> = {
  queueFix: { hands: (me) => ({ [me]: [card('p901', 'synthetic-monitor')] }), act: (s, me) => step(s, P(me), { t: 'queueFix', iid: 'p901', target: 'portal' }, 11) },
  check: { hands: (me) => ({ [me]: [card('p902', 'topology-discovery')] }), act: (s, me) => step(s, P(me), { t: 'check', iid: 'p902', target: 'portal' }, 12) },
  resource: { hands: (me) => ({ [me]: [card('p903', 'rent-spare-bandwidth')] }), act: (s, me) => step(s, P(me), { t: 'resource', iid: 'p903' }, 13) },
  release: { hands: (me) => ({ [me]: [card('p903', 'change-the-channel')] }), act: (s, me) => step(s, P(me), { t: 'release', iids: ['p903'] }, 14) },
  combine: {
    hands: (me) => ({ [me]: [card('p904', 'change-the-channel'), card('p905', 'site-survey')] }),
    act: (s, me) => step(s, P(me), { t: 'combine', recipe: 'full-radio-retune', parts: ['p904', 'p905'] }, 15),
  },
  proposeTrade: {
    hands: (_m, a, b) => ({ [a]: [card('p911', 'load-balancer-rebalance')], [b]: [card('p921', 'bgp-traffic-engineering')] }),
    act: (s, _m, a, b) => step(s, P(a), { t: 'proposeTrade', to: b, give: ['p911'], take: ['p921'] }, 16),
  },
  acceptTrade: {
    hands: (_m, a, b) => ({ [a]: [card('p911', 'load-balancer-rebalance')], [b]: [card('p921', 'bgp-traffic-engineering')] }),
    act: (s, _m, a, b) => step(s, P(b), { t: 'acceptTrade', tradeId: s.trades[0]!.id }, 17),
  },
  refuseTrade: {
    hands: (_m, a, b) => ({ [a]: [card('p911', 'load-balancer-rebalance')], [b]: [card('p921', 'bgp-traffic-engineering')] }),
    act: (s, _m, a, b) => step(s, P(b), { t: 'refuseTrade', tradeId: s.trades[0]!.id }, 18),
  },
};

function run(name: string, doIt: boolean): { atTurnEnd: string; atGmTurn: Record<string, unknown> } {
  const setup = HIDDEN[name]!;
  let s = step(started(3), P(started(3).turnOrder[0]!), { t: 'beginTurn', quizCorrect: false });
  const me = cur(s);
  const [a, b] = [0, 1, 2].filter((x) => x !== me) as [number, number];
  s = structuredClone(s);
  for (const [seat, hand] of Object.entries(setup.hands(me, a, b))) s.seats[Number(seat)]!.hand = hand;
  // Same stars in both runs, so only the action differs.
  for (const seat of s.seats) seat.stars = 5;
  if (name === 'acceptTrade' || name === 'refuseTrade') s = step(s, P(a), { t: 'proposeTrade', to: b, give: ['p911'], take: ['p921'] }, 16);
  if (doIt) s = setup.act(s, me, a, b);
  s = structuredClone(s);
  s.seats[me]!.hand = [];
  s = step(s, P(me), { t: 'endTurn' });
  const atTurnEnd = JSON.stringify(viewFor(s, gmV));
  s = toGmTurn(s);
  // The GM combines during its turn: the new card's iid must not depend on hidden player activity.
  s = structuredClone(s);
  s.gm.hand = [card('g901', 'broadcast-storm'), card('g902', 'shut-down-ports'), card('g903', 'stale-mac-table')];
  s = step(s, GM, { t: 'gmCombine', recipe: 'switching-loop-meltdown', parts: ['g901', 'g902', 'g903'] }, 31);
  const g = JSON.parse(JSON.stringify(viewFor(s, gmV))) as Record<string, unknown>;
  delete g.queue;
  delete g.checkTargets;
  return { atTurnEnd, atGmTurn: g };
}

for (const name of Object.keys(HIDDEN)) {
  test(`GM view is identical with and without hidden action: ${name}`, () => {
    const withIt = run(name, true);
    const without = run(name, false);
    assert.equal(withIt.atTurnEnd, without.atTurnEnd, 'differs at the end of the seat turn');
    assert.deepEqual(withIt.atGmTurn, without.atGmTurn, 'differs at gm_turn');
  });
}

test('every viewer gets difficulty; only the player\'s own me carries began', () => {
  let s = started(3);
  const me = cur(s);
  const other = [0, 1, 2].find((x) => x !== me)!;
  for (const v of [pV(me), pV(other), gmV, adminV]) assert.equal(viewFor(s, v).difficulty, 'beginner');
  assert.deepEqual(viewFor(s, pV(me)).me, { seat: me, began: false, activeUsed: false, bonusStars: 0 });
  s = step(s, P(me), { t: 'beginTurn', quizCorrect: false });
  assert.deepEqual(viewFor(s, pV(me)).me, { seat: me, began: true, activeUsed: false, bonusStars: 0 });
  assert.deepEqual(viewFor(s, pV(other)).me, { seat: other, began: false, activeUsed: false, bonusStars: 0 });
  assert.equal(viewFor(s, gmV).me, undefined);
  assert.equal(viewFor(s, adminV).me, undefined);
  // Seat rows carry no began flag for anyone.
  for (const v of [pV(me), gmV, adminV]) for (const row of viewFor(s, v).seats) assert.ok(!('began' in row));
});

test('GM combine iid is the same with and without hidden player combine (separate iid counters)', () => {
  const withIt = run('combine', true);
  const without = run('combine', false);
  const g = JSON.stringify(withIt.atGmTurn.gmHand);
  assert.equal(g, JSON.stringify(without.atGmTurn.gmHand));
  assert.match(g, /"iid":"g\d+"/);
});

test('viewFor throws for an unknown seat', () => {
  const s = started(3);
  assert.throws(() => viewFor(s, pV(99)), /unknown_seat/);
  assert.throws(() => viewFor(s, pV(-1)), /unknown_seat/);
  assert.throws(() => eventsForViewer(s, pV(3)), /unknown_seat/);
});

test('eventsForViewer slices concatenate to the full view events', () => {
  const s = afterResolution();
  for (const v of [gmV, adminV, pV(0)]) {
    const full = viewFor(s, v).events;
    assert.deepEqual(eventsForViewer(s, v), full);
    for (let k = 0; k <= full.length; k++) {
      const tail = eventsForViewer(s, v, k);
      assert.deepEqual(tail, full.slice(k));
    }
    // Slices taken at successive positions concatenate to the full list.
    const joined = [];
    let pos = 0;
    for (const upTo of [3, 5, full.length]) {
      const slice = eventsForViewer({ ...s, events: s.events }, v, pos).slice(0, Math.max(0, upTo - pos));
      joined.push(...slice);
      pos += slice.length;
    }
    assert.deepEqual(joined, full);
  }
});

test('gmTurnEnded carries the rotation and back emits seatBack, both visible to the GM', () => {
  let s = structuredClone(toGmTurn(midTurn()));
  const rot = s.rotation;
  s = step(s, GM, { t: 'gmEndTurn' });
  const ev = viewFor(s, gmV).events.find((e) => e.type === 'gmTurnEnded')!;
  assert.deepEqual(ev.data, { rotation: rot });
  s.seats[1]!.away = true;
  s = step(s, P(1), { t: 'back' });
  const back = viewFor(s, gmV).events.filter((e) => e.type === 'seatBack');
  assert.deepEqual(back.map((e) => e.data), [{ seat: 1 }]);
});

test('probes show to players only (the GM after the end); fortify stays hidden from everyone, lockedIn is public', () => {
  const s = structuredClone(started(3));
  s.assets[0]!.probe = true;
  for (const v of [gmV, pV(0), adminV]) {
    const assets = viewFor(s, v).assets;
    for (const a of assets) {
      assert.ok(!('fortify' in a), `fortify leaked to ${v.kind}`);
      assert.deepEqual(a.lockedIn, []); // a lock-in is public: the GM placed it and everyone can see it
    }
    assert.equal(assets[0]!.probe === true, v.kind === 'player', `probe for ${v.kind}`);
    assert.ok(assets.slice(1).every((a) => !('probe' in a)));
  }
  s.phase = 'ended';
  assert.equal(viewFor(s, gmV).assets[0]!.probe, true);
  assert.equal('probe' in viewFor(s, adminV).assets[0]!, false);
});

test('every viewer sees the public turn order, as a copy', () => {
  const s = started(3);
  assert.equal(s.turnOrder.length, 3);
  for (const v of [gmV, adminV, pV(0), pV(1), pV(2)]) {
    const view = viewFor(s, v);
    assert.deepEqual(view.turnOrder, s.turnOrder);
    assert.notEqual(view.turnOrder, s.turnOrder);
  }
  assert.deepEqual(viewFor(lobby(2), gmV).turnOrder, []);
});
