// The hidden-information suite (spec section 8, 21.5; Plan 1b Task 10). Four layers:
//  1. an independent catalogue of who may read which part of every event type (fails when an event type is added unclassified);
//  2. a fuzz run of seeded bot games, asserting at EVERY step what each viewer role (each seat, GM, admin) may see, with a
//     key-path allow-list for the whole view JSON so an unknown field fails the test;
//  3. two-run property tests for each hidden action (equip, hero actives, probes, hero choice, repair, Blind Spot);
//  4. end-reveal and slicing checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import { applyAction } from '../../src/rules/actions.ts';
import type { Action, Actor } from '../../src/rules/actions.ts';
import { createGame } from '../../src/rules/state.ts';
import type { CardInstance, GameState } from '../../src/rules/state.ts';
import { EVENT_TYPES } from '../../src/rules/events.ts';
import { eventsForViewer, viewFor } from '../../src/rules/views.ts';
import type { Viewer } from '../../src/rules/views.ts';
import type { Content, Instant } from '../../src/rules/types.ts';
import { hasKeyword } from '../../src/rules/keywords.ts';
import { loadContent } from '../../src/content/load.ts';
import { runGame } from '../../sim/simulate.ts';
import type { Scenario } from '../../sim/simulate.ts';
import { testContent, testDeck, testHero } from '../helpers.ts';

const SYS: Actor = { kind: 'system' };
const GM: Actor = { kind: 'gm' };
const P = (seat: number): Actor => ({ kind: 'player', seat });
const gmV: Viewer = { kind: 'gm' };
const adminV: Viewer = { kind: 'admin' };
const pV = (seat: number): Viewer => ({ kind: 'player', seat });
const cur = (s: GameState): number => s.turnOrder[s.turnIndex]!;
const card = (iid: string, defId: string): CardInstance => ({ iid, defId });

// ---------------------------------------------------------------- 1. the event catalogue, written from the spec

interface Aud { all?: string[]; players?: string[]; gm?: string[] }
// Which parts of each event exist, and the data keys in each. The GM and the admin read `all` (and `gm`); players read `all` and `players`;
// the GM also reads `players` after the end. Anything absent here is a new event type nobody has classified: the test fails.
const CATALOGUE: Record<string, Aud> = {
  joined: { all: ['seat'], players: ['hero'] },
  left: { all: ['seat'] },
  started: { all: ['players'] },
  turnBegan: { all: ['seat'], players: ['drew'] },
  combined: { players: ['seat', 'recipe', 'result'] },
  fixQueued: { players: ['seat', 'card', 'target', 'qid'] },
  gearEquipped: { players: ['seat', 'card'] },
  probePlaced: { players: ['seat', 'target'] },
  infraInstalled: { all: ['card'] },
  heroActiveUsed: { players: ['seat', 'hero', 'instant', 'n', 'qid', 'to'] },
  gmHeroActiveUsed: { all: ['hero', 'asset'] },
  checkUsed: { players: ['seat', 'target', 'result'] },
  utilityUsed: { players: ['seat', 'card', 'instant', 'n', 'to'] },
  resourceUsed: { players: ['seat', 'card'] },
  released: { players: ['seat', 'count'] },
  turnEnded: { all: ['seat'] },
  turnTimedOut: { all: ['seat', 'away'] },
  seatBack: { all: ['seat'] },
  tradeProposed: { players: ['tradeId', 'from', 'to', 'give', 'take'] },
  tradeAccepted: { players: ['tradeId', 'from', 'to', 'give', 'take'] },
  tradeRefused: { players: ['tradeId', 'from', 'to'] },
  tradeWithdrawn: { players: ['tradeId', 'from', 'to'] },
  gmTurnBegan: { all: ['rotation'] },
  snagPlaced: { all: ['target'], players: ['card'], gm: ['card'] },
  redHerringRevealed: { players: ['target', 'card'] },
  fixCountered: { all: ['qid', 'card'] },
  fixRolledBack: { all: ['qid'] },
  fixFrozen: { all: ['qid', 'card'], players: ['seat'] },
  blindSpotUsed: { all: ['target'], gm: ['found'] },
  assetRepaired: { all: ['target', 'card'] },
  gmResourceUsed: { all: ['card'] },
  gmCombined: { all: ['recipe', 'result'] },
  gmReleased: { all: ['count'] },
  gmTurnEnded: { all: ['rotation'] },
  gmTimedOut: { all: ['missed'] },
  fixResolved: {
    all: ['target', 'card', 'rolls', 'crit', 'goodMatch', 'hitChance', 'hit', 'damage', 'why', 'bonus'],
    players: ['seat', 'qid', 'mods', 'fired', 'rolledBack'],
  },
  fixCancelled: { all: ['target', 'card'], players: ['seat', 'qid'] },
  paused: { all: [] },
  resumed: { all: [] },
  gameEnded: { all: ['winner'] },
};
// Optional keys (may be absent from a real event).
const OPTIONAL = new Set(['qid', 'to', 'asset', 'result']);
// Events the GM must never read before the end, whatever else changes: they only exist in the players' part.
const GM_BLIND = ['combined', 'fixQueued', 'gearEquipped', 'probePlaced', 'heroActiveUsed', 'checkUsed', 'utilityUsed', 'resourceUsed', 'released',
  'tradeProposed', 'tradeAccepted', 'tradeRefused', 'tradeWithdrawn', 'redHerringRevealed'];

function visibleKeys(type: string, viewer: Viewer, ended: boolean): string[] | null {
  const a = CATALOGUE[type];
  if (!a) throw new Error(`event type ${type} is not in the hidden-information catalogue`);
  const parts: Array<keyof Aud> =
    viewer.kind === 'player' ? ['all', 'players']
      : viewer.kind === 'gm' ? (ended ? ['all', 'players', 'gm'] : ['all', 'gm'])
        : type === 'blindSpotUsed' ? ['all'] : ['all', 'gm'];
  const present = parts.filter((p) => a[p] !== undefined);
  return present.length === 0 ? null : [...new Set(present.flatMap((p) => a[p]!))];
}

test('the catalogue classifies every event type, and the GM-blind ones have no all or gm part', () => {
  assert.deepEqual([...EVENT_TYPES].sort(), Object.keys(CATALOGUE).sort(), 'a new event type needs a row in CATALOGUE');
  for (const t of GM_BLIND) {
    assert.ok(EVENT_TYPES.includes(t as never), t);
    assert.equal(CATALOGUE[t]!.all, undefined, `${t}.all`);
    assert.equal(CATALOGUE[t]!.gm, undefined, `${t}.gm`);
  }
  // and the other direction: nothing outside the list is silently players-only
  const playersOnly = EVENT_TYPES.filter((t) => CATALOGUE[t]!.all === undefined && CATALOGUE[t]!.gm === undefined).sort();
  assert.deepEqual(playersOnly, [...GM_BLIND].sort());
});

// A state with one event of every type, each part filled with sentinel keys from the catalogue: what each viewer gets must be exactly the visible parts.
test('eventsForViewer: every event type reaches each role with exactly its parts', () => {
  const base = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, testContent());
  for (const ended of [false, true]) {
    const s = structuredClone(base);
    s.phase = ended ? 'ended' : 'gm_turn';
    s.seats.push(...structuredClone(started(2).seats));
    s.events = EVENT_TYPES.map((type, i) => {
      const a = CATALOGUE[type]!;
      const e: Record<string, unknown> = { seq: i + 1, type };
      for (const p of ['all', 'players', 'gm'] as const) if (a[p]) e[p] = Object.fromEntries(a[p]!.map((k) => [`${k}`, `${p}-${k}`]));
      return e as never;
    });
    const roles: Viewer[] = [gmV, adminV, pV(0), pV(1)];
    for (const v of roles) {
      const got = eventsForViewer(s, v);
      const want: string[] = EVENT_TYPES.filter((t) => visibleKeys(t, v, ended) !== null);
      assert.deepEqual(got.map((e) => e.type), want, `${v.kind} ended=${ended}`);
      for (const e of got) assert.deepEqual(Object.keys(e.data).sort(), [...visibleKeys(e.type, v, ended)!].sort(), `${v.kind} ${e.type} ended=${ended}`);
      assert.deepEqual(got.map((e) => e.seq), got.map((_, i) => i + 1), 'seq counts the viewer\'s own events');
    }
  }
});

// ---------------------------------------------------------------- 2. key-path allow-lists for whole views

/** Every path in a JSON value: arrays are `[]`, objects `.key`; containers and leaves alike. */
function paths(v: unknown, at = '', out: Set<string> = new Set()): Set<string> {
  if (at) out.add(at);
  if (Array.isArray(v)) v.forEach((x) => paths(x, `${at}[]`, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) paths(x, at ? `${at}.${k}` : k, out);
  return out;
}
const expand = (leaves: string[]): Set<string> => {
  const out = new Set<string>();
  for (const l of leaves) {
    let at = '';
    for (const part of l.split(/(?=\[\]|\.)/)) { at += part; out.add(at.replace(/^\./, '')); }
  }
  return out;
};

const CARD = (p: string): string[] => [`${p}[].iid`, `${p}[].defId`];
const COMMON = [
  'phase', 'rotation', 'roundCap', 'difficulty', 'turnSeat', 'turnOrder[]', 'winner',
  'assets[].id', 'assets[].name', 'assets[].zone', 'assets[].domain', 'assets[].baseHp', 'assets[].maxHp', 'assets[].hp', 'assets[].restored', 'assets[].lockedIn[]',
  'assets[].snags[].iid', 'assets[].snags[].defId', 'assets[].snags[].snagPower[]', 'assets[].snags[].domain', 'assets[].snags[].remaining',
  'links[][]', 'seats[].seat', 'seats[].away', 'gm.hero', ...CARD('gm.infra'),
  'queue[].qid', 'queue[].card.defId', 'queue[].target', 'queue[].rolledBack', 'queue[].mods[].src', 'queue[].mods[].fixPower', 'queue[].mods[].dmg',
  'events[].seq', 'events[].type', // the data of an event is checked against the catalogue
];
const PLAYER = [...COMMON, 'assets[].probe', 'assets[].check.snagPower[]', 'assets[].check.gem', 'seats[].stars', 'seats[].hero', ...CARD('seats[].hand'), ...CARD('seats[].gear'),
  'me.seat', 'me.began', 'me.activeUsed', 'me.bonusStars', ...CARD('me.scry'), 'trades[].id', 'trades[].from', 'trades[].to', 'trades[].give[]', 'trades[].take[]', 'queue[].card.iid', 'queue[].seat'];
const GM_VIEW = [...COMMON, 'assets[].gem', 'gmHand[].iid', 'gmHand[].defId', 'gmStars', 'gmActiveUsed', 'checkTargets[]'];
const ADMIN_VIEW = [...COMMON, 'assets[].gem', 'seats[].stars', 'queue[].seat', 'checkTargets[]'];
const ALLOW = {
  player: expand(PLAYER),
  playerEnded: expand([...PLAYER, 'assets[].gem', 'gmHand[].iid', 'gmHand[].defId']),
  gm: expand(GM_VIEW),
  gmEnded: expand([...GM_VIEW, 'assets[].probe', 'seats[].stars', 'seats[].hero', ...CARD('seats[].hand'), ...CARD('seats[].gear'), 'queue[].card.iid', 'queue[].seat']),
  admin: expand(ADMIN_VIEW),
};
function allowFor(v: Viewer, ended: boolean): Set<string> {
  return v.kind === 'player' ? (ended ? ALLOW.playerEnded : ALLOW.player) : v.kind === 'gm' ? (ended ? ALLOW.gmEnded : ALLOW.gm) : ALLOW.admin;
}
const name = (v: Viewer): string => (v.kind === 'player' ? `seat ${v.seat}` : v.kind);

// Subkeys of an event's data that are objects.
const NESTED: Record<string, Set<string>> = {
  rolls: new Set(['bonus', 'fixPower', 'snagPower', 'd100']), bonus: new Set(['fixPower', 'dmg'].sort()), result: new Set(['snagPower', 'gem']),
};
const MOD_KEYS = new Set(['src', 'fixPower', 'dmg']);
const MOD_SRC = new Set(['counter', 'gear', 'hero', 'active', 'probe', 'redHerring', 'fortify']);

function checkEventData(label: string, type: string, data: Record<string, unknown>, v: Viewer, ended: boolean): void {
  const want = visibleKeys(type, v, ended);
  assert.ok(want !== null, `${label}: ${type} must not reach this viewer`);
  for (const k of Object.keys(data)) assert.ok(want.includes(k), `${label}: ${type} carries unknown key ${k}`);
  for (const k of want) if (!OPTIONAL.has(k)) assert.ok(k in data, `${label}: ${type} lacks ${k}`);
  for (const [k, sub] of Object.entries(NESTED)) {
    const val = data[k];
    if (val && typeof val === 'object') for (const kk of Object.keys(val)) assert.ok(sub.has(kk), `${label}: ${type}.${k}.${kk}`);
  }
  if (Array.isArray(data.mods)) {
    for (const m of data.mods as Array<Record<string, unknown>>) {
      for (const kk of Object.keys(m)) assert.ok(MOD_KEYS.has(kk), `${label}: mod key ${kk}`);
      assert.ok(MOD_SRC.has(m.src as string), `${label}: mod src ${String(m.src)}`);
    }
  }
}

// ---------------------------------------------------------------- 2b. the fuzz run

const quoted = (json: string, re: RegExp): string[] => [...json.matchAll(re)].map((m) => m[1]!);

interface Seen { types: Set<string>; steps: number; redHerringHidden: number; probes: number; gear: number }
const seen: Seen = { types: new Set(), steps: 0, redHerringHidden: 0, probes: 0, gear: 0 };

function checkState(s: GameState, content: Content, lastSeq: { n: number }): void {
  const ended = s.phase === 'ended';
  const heroes = s.seats.map((x) => x.hero);
  const gearDefs = new Set(s.seats.flatMap((x) => x.gear.map((g) => g.defId)));
  const gmHidden = new Set([...s.gm.hand, ...s.gmDeck].map((c) => c.iid));
  const visibleToPlayers = new Set<string>();
  for (const x of s.seats) for (const c of [...x.hand, ...x.gear]) visibleToPlayers.add(c.iid);
  for (const q of s.queue) visibleToPlayers.add(q.card.iid);

  const viewers: Viewer[] = [gmV, adminV, ...s.seats.map((x) => pV(x.seat))];
  for (const v of viewers) {
    const label = `${name(v)} @rot ${s.rotation} ${s.phase}`;
    const view = viewFor(s, v);
    const json = JSON.stringify(view);
    const tree = JSON.parse(json) as Record<string, unknown>;

    // (a) key allow-list: any field not named for this role fails.
    const allowed = allowFor(v, ended);
    const { events, ...rest } = tree as { events: unknown[] } & Record<string, unknown>;
    for (const p of paths(rest)) assert.ok(allowed.has(p), `${label}: unexpected view field "${p}"`);

    // (b) events: type and key allow-list per role, positional seq, and slices agree with viewFor.
    (events as Array<{ seq: number; type: string; data: Record<string, unknown> }>).forEach((e, i) => {
      assert.equal(e.seq, i + 1, `${label}: seq`);
      checkEventData(label, e.type, e.data, v, ended);
    });
    const k = s.nextSeq % 7;
    assert.deepEqual(eventsForViewer(s, v, k), view.events.slice(k), `${label}: slice`);

    if (v.kind !== 'player') {
      // (c) GM and admin: no player card, hero, gear, probe, scry, hand or private mod, ever (before the end for the GM).
      if (v.kind === 'admin' || !ended) {
        for (const iid of quoted(json, /"(p\d+)"/g)) assert.fail(`${label}: player iid ${iid} in view`);
        for (const h of heroes) assert.ok(!json.includes(`"${h}"`), `${label}: player hero ${h}`);
        for (const d of gearDefs) assert.ok(!json.includes(`"${d}"`), `${label}: gear ${d}`);
        // Card prose (why/does/teaches) is public printed text and may say "probe"; only the state itself must stay hidden.
        const bare = json.replace(/"(why|does|teaches)":"(?:[^"\\]|\\.)*"/g, '');
        for (const w of ['probe', '"scry', 'activeUsed', 'fired', 'pendingStars', '"hand"', '"deck"', '"discard"', '"gear"']) assert.ok(!bare.includes(w), `${label}: ${w}`);
        for (const q of view.queue) for (const m of q.mods) assert.equal(m.src, 'counter', `${label}: modifier source ${m.src}`);
        for (const q of view.queue) assert.ok(q.card.iid === undefined, `${label}: queue card iid`);
        for (const e of view.events) {
          assert.ok(!GM_BLIND.includes(e.type), `${label}: blind event ${e.type}`);
          if (e.type === 'fixResolved') assert.deepEqual(Object.keys(e.data.bonus as object).sort(), ['fixPower', 'dmg'].sort());
        }
        assert.ok(!/probePlaced|gearEquipped|heroActiveUsed/.test(json), `${label}: hidden event name`);
      }
      if (v.kind === 'admin') {
        for (const iid of quoted(json, /"(g\d+)"/g)) assert.ok(!gmHidden.has(iid), `${label}: GM hand/deck card ${iid}`);
        assert.ok(!('gmHand' in view) && !('gmStars' in view), `${label}: GM private`);
        assert.ok(!view.seats.some((x) => x.hand || x.hero || x.gear), `${label}: admin sees seat private`);
        for (const e of view.events) if (e.type === 'blindSpotUsed') assert.ok(!('found' in e.data), `${label}: Blind Spot result`);
      }
      if (v.kind === 'gm' && !ended) {
        assert.ok(!view.seats.some((x) => x.stars !== undefined), `${label}: stars`);
        for (const q of view.queue) assert.ok(q.seat === undefined, `${label}: queue seat`);
        // the shown queue is exactly the printed cards (no ordering by seat): same multiset as the state's
        if (s.phase === 'gm_turn') assert.deepEqual(view.queue.map((q) => q.qid).sort(), s.queue.map((q) => q.qid).sort());
        else assert.equal(view.queue.length, 0, `${label}: queue shown outside the GM turn`);
      }
    } else {
      // (d) players: not the GM hand, deck or stars; the Gem only by check; redHerring snags concealed; no private GM data.
      const me = s.seats[v.seat]!;
      // (a trade event may name an iid that has moved since: the events are checked separately, so look at the rest of the view)
      for (const iid of quoted(JSON.stringify(rest), /"(p\d+)"/g)) assert.ok(visibleToPlayers.has(iid) || me.deck.slice(0, me.scry ?? 0).some((c) => c.iid === iid),
        `${label}: iid ${iid} is neither a hand, gear, queued card nor the own scry`);
      for (const iid of quoted(json, /"(g\d+)"/g)) assert.ok(ended || !gmHidden.has(iid), `${label}: GM card ${iid}`);
      assert.equal('gmHand' in view, ended, `${label}: gmHand only after the end`);
      assert.ok(!('gmStars' in view) && !('gmActiveUsed' in view) && !('checkTargets' in view), `${label}: GM-only field`);
      assert.equal(view.me?.scry !== undefined, me.scry !== undefined, `${label}: scry exists only while paid for`);
      if (me.scry === undefined) assert.ok(!json.includes('"scry":'), `${label}: scry key`);
      for (const a of view.assets) {
        const st = s.assets.find((x) => x.id === a.id)!;
        if (!ended) assert.ok(!('gem' in a), `${label}: gem flag on ${a.id}`);
        else assert.equal(a.gem, st.gem);
        const r = s.checkKnown[a.id];
        assert.deepEqual(a.check, r ? { ...(r.snagPower ? { snagPower: r.snagPower } : {}), ...(r.gem !== undefined ? { gem: r.gem } : {}) } : undefined, `${label}: check of ${a.id}`);
        assert.equal(a.probe === true, st.probe, `${label}: players know every probe`);
        // a concealed redHerring snag is a bare placeholder until the resolution has finished
        for (const d of st.snags.filter((x) => x.concealed)) {
          const row = a.snags.find((x) => x.iid === d.iid)!;
          if (!ended) {
            assert.deepEqual([row.defId, row.snagPower, row.remaining], ['hidden', [0, 0], 0], `${label}: redHerring ${d.defId} on ${a.id}`);
            seen.redHerringHidden++;
          }
        }
      }
      for (const e of view.events) {
        if (e.type === 'snagPlaced' && !ended) assert.ok(e.data.card === 'hidden' || !hasKeyword(content.cards.get(e.data.card as string) as never, 'redHerring'), `${label}: redHerring named in snagPlaced`);
        assert.ok(!('found' in e.data), `${label}: Blind Spot result`);
      }
      // the view lists only own queue seat info it may: players see who queued
      assert.deepEqual(view.queue.map((q) => q.seat).sort(), s.queue.map((q) => q.seat).sort());
    }
  }

  // The reveal of a redHerring comes only with the finished resolution: nothing is concealed any more on that target.
  for (const e of s.events) {
    if (e.seq <= lastSeq.n) continue;
    seen.types.add(e.type);
    if (e.type === 'redHerringRevealed') {
      const a = s.assets.find((x) => x.id === (e.players as { target: string }).target)!;
      assert.ok(!a.snags.some((d) => d.concealed), 'redHerring revealed while another is still concealed');
      assert.equal(s.queue.length, 0, 'redHerring revealed before the resolution finished');
    }
    // raw parts follow the catalogue as well: nothing is placed in a part it does not belong to
    const cat = CATALOGUE[e.type]!;
    for (const p of ['all', 'players', 'gm'] as const) {
      const part = (e as unknown as Record<string, object | undefined>)[p];
      if (part === undefined) assert.equal(cat[p], undefined, `${e.type}.${p} missing`);
      else for (const key of Object.keys(part)) assert.ok(cat[p]?.includes(key), `${e.type}.${p}.${key} is not in the catalogue`);
    }
    if (e.type === 'fixResolved') {
      // Inference check: the GM's one bonus total must explain the rolled FIX, so a roll outside the printed range plus the total can never
      // betray a probe (or gear, or a hero) by itself.
      const all = e.all as { card: string; rolls: { fixPower: number }; bonus: { fixPower: number } };
      const fixPower = (content.cards.get(all.card) as unknown as { fixPower: [number, number] }).fixPower;
      assert.ok(all.rolls.fixPower >= Math.max(0, fixPower[0] + all.bonus.fixPower) && all.rolls.fixPower <= Math.max(0, fixPower[1] + all.bonus.fixPower),
        `rolled FIX ${all.rolls.fixPower} lies outside ${fixPower} + total ${all.bonus.fixPower}: the roll leaks a bonus the total omits`);
    }
    if (e.type === 'probePlaced') seen.probes++;
    if (e.type === 'gearEquipped') seen.gear++;
  }
  lastSeq.n = s.nextSeq - 1;

  if (ended) {
    // the end reveal: everything
    const gv = viewFor(s, gmV);
    for (const x of s.seats) {
      const sv = gv.seats.find((y) => y.seat === x.seat)!;
      assert.equal(sv.hero, x.hero);
      assert.deepEqual(sv.hand, x.hand.map((c) => ({ iid: c.iid, defId: c.defId })));
      assert.deepEqual(sv.gear, x.gear.map((c) => ({ iid: c.iid, defId: c.defId })));
    }
    for (const x of s.seats) assert.ok(viewFor(s, pV(x.seat)).gmHand, 'players see the GM hand after the end');
    // the admin still never sees hands
    assert.ok(!viewFor(s, adminV).seats.some((x) => x.hand));
  }
}
function fuzz(content: Content, runs: Array<{ players: number; difficulty: 'beginner' | 'intermediate' | 'advanced'; scenario: Scenario; seed: number }>): void {
  for (const r of runs) {
    const lastSeq = { n: 0 };
    runGame(content, { ...r, check: (s) => { seen.steps++; checkState(s, content, lastSeq); } });
  }
}

test('fuzz: every view and event of seeded bot games, for every role, at every step', { timeout: 280_000 }, () => {
  const content = testContent();
  const runs: Parameters<typeof fuzz>[1] = [];
  const tiers = ['beginner', 'intermediate', 'advanced'] as const;
  const scenarios: Scenario[] = ['starter', 'full', 'mixed'];
  let seed = 9000;
  for (const scenario of scenarios) for (const players of [2, 3, 5]) for (const difficulty of tiers) runs.push({ players, difficulty, scenario, seed: seed++ });
  fuzz(content, runs);
  // the shipped balance too: different numbers must not change who sees what
  const real = loadContent('content');
  fuzz(real, [
    { players: 4, difficulty: 'beginner', scenario: 'full', seed: 7001 },
    { players: 5, difficulty: 'intermediate', scenario: 'full', seed: 7002 },
    { players: 3, difficulty: 'advanced', scenario: 'mixed', seed: 7003 },
  ]);
  // The run must have been worth it: the hidden things happened.
  for (const t of ['gearEquipped', 'heroActiveUsed', 'probePlaced', 'fixResolved', 'snagPlaced', 'fixQueued', 'tradeAccepted', 'gameEnded']) {
    assert.ok(seen.types.has(t), `the fuzz run never produced ${t}`);
  }
  console.log('fuzz coverage:', [...seen.types].sort().join(' '), `| redHerring placeholders ${seen.redHerringHidden}, probes ${seen.probes}, gear ${seen.gear}`);
  assert.ok(seen.steps > 1000, `only ${seen.steps} steps checked`);
});

// ---------------------------------------------------------------- 3. two-run property tests

const base = testContent();
function step(c: Content, s: GameState, actor: Actor, a: Action, seed = 1): GameState {
  const r = applyAction(s, actor, a, c, seededDice(seed));
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.error}`);
  return r.state;
}
function started(players: number, c: Content = base): GameState {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, c);
  for (let i = 0; i < players; i++) s = step(c, s, SYS, { t: 'join', hero: testHero('player'), deck: testDeck('player') });
  return step(c, s, GM, { t: 'start' }, 7);
}

const SERVICE = 'service-engineer';
const OPERATOR = 'network-operator';
const SOCIAL = 'mobility-engineer';

/** The hero's content with one instant swapped in (a hero no shipped instant covers). */
function withInstant(hero: string, instant: Instant): Content {
  const heroes = new Map(base.heroes);
  const h = heroes.get(hero)!;
  heroes.set(hero, { ...h, active: { ...h.active, instant } });
  return { ...base, heroes };
}
/** A twin of a hero: another id, same colours, passive and active. */
function withTwin(hero: string): { c: Content; twin: string } {
  const heroes = new Map(base.heroes);
  heroes.set(`${hero}-twin`, { ...heroes.get(hero)!, id: `${hero}-twin`, name: `${hero} twin` });
  return { c: { ...base, heroes }, twin: `${hero}-twin` };
}

interface Run { c: Content; hero: string; deckOf?: string }
// A rich, begun player turn of two seats; the current seat holds two syntheticMonitor plus `extra` cards.
function playerTurn(r: Run, extra: CardInstance[] = []): GameState {
  const { c, hero } = r;
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, c);
  for (let i = 0; i < 2; i++) s = step(c, s, SYS, { t: 'join', hero, deck: testDeck('player', r.deckOf ?? hero) });
  s = step(c, s, GM, { t: 'start' }, 7);
  s = step(c, s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
  s = structuredClone(s);
  s.seats[cur(s)]!.hand = [card('p901', 'synthetic-monitor'), card('p902', 'synthetic-monitor'), ...extra];
  s.seats[cur(s)]!.stars = 10;
  return s;
}
const edge = (s: GameState): string => s.assets.find((a) => a.zone === 'edge')!.id;

// What differs between the two runs, by key path (array indices folded to []).
function diff(a: unknown, b: unknown, at = '', out: string[] = []): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) { a.forEach((x, i) => diff(x, b[i], `${at}[]`, out)); return out; }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff((a as never)[k], (b as never)[k], at ? `${at}.${k}` : k, out);
    return out;
  }
  out.push(at);
  return out;
}
// After the resolution a hidden bonus may move only these: the roll, the odds, the outcome, damage, the aggregate total and what the damage did to an asset.
const AFTER_RESOLUTION = /^(events\[\]\.data\.(bonus\.(fixPower|dmg)|hitChance|hit|damage|why|rolls\.(bonus|fixPower|def|d100))|assets\[\]\.(hp|restored))$/;

const stripStars = (v: ReturnType<typeof viewFor>): unknown => ({ ...v, seats: v.seats.map(({ stars: _s, ...x }) => x) });

interface Snap { label: string; gm: string; admin: string; gmEvents: string }
function snap(s: GameState, label: string): Snap {
  return {
    label,
    gm: JSON.stringify(viewFor(s, gmV)),
    admin: JSON.stringify(stripStars(viewFor(s, adminV))), // an admin sees stars (not a hidden fact), which a purchase changes
    gmEvents: JSON.stringify(eventsForViewer(s, gmV)),
  };
}

/**
 * Plays one run: the current seat queues an syntheticMonitor on an edge asset, `hidden` happens (or not), every seat ends its turn and the GM ends its
 * own (optionally after `gmMove`). Returns the GM-facing snapshots before resolution and the two views after it, plus the player views.
 */
type Step = (s: GameState) => GameState;
// A hidden action: `before` happens before the fix is queued (gear and passives are frozen into it then), `after` once it is queued (an active names it).
type Hidden = Step | { before?: Step; after?: Step };
function play(r: Run, hiddenIn: Hidden | null, opts: { extra?: CardInstance[]; prep?: (s: GameState) => GameState; gmMove?: (s: GameState) => GameState } = {}) {
  let s = playerTurn(r, opts.extra);
  if (opts.prep) s = opts.prep(s);
  const hidden = typeof hiddenIn === 'function' ? { after: hiddenIn } : hiddenIn;
  const me = cur(s);
  if (hidden?.before) s = hidden.before(s);
  s = step(r.c, s, P(me), { t: 'queueFix', iid: 'p901', target: edge(s) }, 11);
  const snaps: Snap[] = [snap(s, 'after queue')];
  if (hidden?.after) s = hidden.after(s);
  snaps.push(snap(s, 'after the hidden action'));
  while (s.phase === 'player_turn') {
    if (!s.seats[cur(s)]!.began) s = step(r.c, s, P(cur(s)), { t: 'beginTurn', quizCorrect: false });
    s = structuredClone(s);
    s.seats[cur(s)]!.hand = [];
    s = step(r.c, s, P(cur(s)), { t: 'endTurn' });
  }
  snaps.push(snap(s, 'GM turn'));
  if (opts.gmMove) { s = opts.gmMove(s); snaps.push(snap(s, 'after the GM move')); }
  const before = s;
  s = step(r.c, s, GM, { t: 'gmEndTurn' }, 22);
  assert.equal(s.phase, 'player_turn', 'the game goes on after the resolution');
  return { snaps, before, after: s, gmAfter: viewFor(s, gmV), adminAfter: stripStars(viewFor(s, adminV)) };
}

function property(label: string, r: Run, hidden: Hidden, opts: Parameters<typeof play>[2] & { changes?: boolean } = {}): void {
  test(`two-run: ${label}: the GM and admin see the same until resolution, then only the aggregate roll data differs`, () => {
    const a = play(r, null, opts);
    const b = play(r, hidden, opts);
    for (let i = 0; i < a.snaps.length; i++) {
      assert.equal(b.snaps[i]!.gm, a.snaps[i]!.gm, `GM view ${a.snaps[i]!.label}`);
      assert.equal(b.snaps[i]!.admin, a.snaps[i]!.admin, `admin view ${a.snaps[i]!.label}`);
      assert.equal(b.snaps[i]!.gmEvents, a.snaps[i]!.gmEvents, `GM events ${a.snaps[i]!.label}`);
    }
    for (const [who, x, y] of [['GM', a.gmAfter, b.gmAfter], ['admin', a.adminAfter, b.adminAfter]] as const) {
      for (const p of diff(x, y)) assert.ok(AFTER_RESOLUTION.test(p), `${who} view differs after the resolution at "${p}"`);
    }
    if (opts.changes) assert.notEqual(JSON.stringify(a.gmAfter), JSON.stringify(b.gmAfter), 'the hidden action changed the outcome numbers (the test is not vacuous)');
  });
}

const GEAR = card('p950', 'field-engineers-toolkit');
property('equip gear', { c: base, hero: SERVICE }, { before: (s) => step(base, s, P(cur(s)), { t: 'equip', iid: 'p950' }) }, { extra: [GEAR], changes: true });
property('hero active: boost', { c: base, hero: SERVICE }, (s) => {
  const q = s.queue.find((x) => x.seat === cur(s))!;
  return step(base, s, P(cur(s)), { t: 'heroActive', qid: q.qid });
}, { changes: true });
property('hero active: scry (both steps)', { c: base, hero: OPERATOR }, (s) => {
  const me = cur(s);
  let t = step(base, s, P(me), { t: 'heroActive' });
  const top = t.seats[me]!.deck.slice(0, 3).map((c) => c.iid);
  t = step(base, t, P(me), { t: 'heroActive', order: [...top].reverse() });
  return t;
});
property('hero active: scry (one step, with the order)', { c: base, hero: OPERATOR }, (s) => {
  const me = cur(s);
  return step(base, s, P(me), { t: 'heroActive', order: s.seats[me]!.deck.slice(0, 3).map((c) => c.iid).reverse() });
});
property('hero active: draw now', { c: base, hero: SOCIAL }, (s) => step(base, s, P(cur(s)), { t: 'heroActive' }));
{
  const give = withInstant(SERVICE, { e: 'giveStars', n: 3 });
  property('hero active: give stars', { c: give, hero: SERVICE }, (s) => step(give, s, P(cur(s)), { t: 'heroActive', seat: s.turnOrder.find((x) => x !== cur(s))! }));
}
property('a probe already on the asset', { c: base, hero: SERVICE }, (s) => {
  const t = structuredClone(s);
  t.assets.find((a) => a.id === edge(s))!.probe = true;
  return t;
}, { changes: true });
property('equipped gear AND a hero boost AND a probe together', { c: base, hero: SERVICE }, {
  before: (s) => step(base, s, P(cur(s)), { t: 'equip', iid: 'p950' }),
  after: (s) => {
    const t = step(base, s, P(cur(s)), { t: 'heroActive', qid: s.queue.find((x) => x.seat === cur(s))!.qid });
    const u = structuredClone(t);
    u.assets.find((a) => a.id === edge(s))!.probe = true;
    return u;
  },
}, { extra: [GEAR], changes: true });
{
  // a hero choice: the same colours and an equal passive, different hero: the GM view never differs, to the last byte
  const { c, twin } = withTwin(SERVICE);
  test('two-run: choosing a different hero with the same colours and passive changes nothing the GM or admin can see', () => {
    const a = play({ c, hero: SERVICE }, null);
    const b = play({ c, hero: twin, deckOf: SERVICE }, null);
    for (let i = 0; i < a.snaps.length; i++) {
      assert.equal(b.snaps[i]!.gm, a.snaps[i]!.gm);
      assert.equal(b.snaps[i]!.admin, a.snaps[i]!.admin);
      assert.equal(b.snaps[i]!.gmEvents, a.snaps[i]!.gmEvents);
    }
    assert.equal(JSON.stringify(b.gmAfter), JSON.stringify(a.gmAfter));
    assert.equal(JSON.stringify(b.adminAfter), JSON.stringify(a.adminAfter));
    // the players do see it
    assert.ok(JSON.stringify(viewFor(b.after, pV(0))).includes(`"${twin}"`));
    assert.ok(!JSON.stringify(viewFor(b.after, gmV)).includes(twin));
  });
}

// GM actions on a hidden probe
const repairCard = card('g901', 'the-fault-returns');
const blindCard = card('g902', 'monitoring-blind-spot');
function gmHolds(s: GameState): GameState { const t = structuredClone(s); t.gm.hand = [repairCard, blindCard]; t.gm.stars = 20; return t; }
const withProbe = (s: GameState): GameState => { const t = structuredClone(s); t.assets.find((a) => a.id === edge(s))!.probe = true; return t; };

test('two-run: a GM repair of an asset with and without a probe looks identical to everyone, now and after the resolution', () => {
  const repair = (s: GameState): GameState => step(base, gmHolds(s), GM, { t: 'gmRepair', iid: 'g901', target: edge(s) });
  const a = play({ c: base, hero: SERVICE }, null, { gmMove: repair });
  const b = play({ c: base, hero: SERVICE }, null, { prep: withProbe, gmMove: repair });
  // the repair removed the probe: nothing about the run can tell the two apart any more, for the GM, the admin or the players
  assert.equal(b.before.assets.find((x) => x.id === edge(b.before))!.probe, false);
  for (let i = 0; i < a.snaps.length; i++) {
    if (a.snaps[i]!.label === 'after queue' || a.snaps[i]!.label === 'after the hidden action') continue;
    assert.equal(b.snaps[i]!.gm, a.snaps[i]!.gm, a.snaps[i]!.label);
    assert.equal(b.snaps[i]!.admin, a.snaps[i]!.admin, a.snaps[i]!.label);
    assert.equal(b.snaps[i]!.gmEvents, a.snaps[i]!.gmEvents, a.snaps[i]!.label);
  }
  assert.equal(JSON.stringify(b.gmAfter), JSON.stringify(a.gmAfter));
  assert.equal(JSON.stringify(b.adminAfter), JSON.stringify(a.adminAfter));
});

test('two-run: a Blind Spot tells only the GM whether there was a probe; the admin and the players learn nothing from it', () => {
  const blindSpot = (s: GameState): GameState => step(base, gmHolds(s), GM, { t: 'gmBlindSpot', iid: 'g902', target: edge(s) });
  const a = play({ c: base, hero: SERVICE }, null, { gmMove: blindSpot });
  const b = play({ c: base, hero: SERVICE }, null, { prep: withProbe, gmMove: blindSpot });
  const blindSnap = a.snaps.length - 1;
  // the GM reads `found`
  assert.deepEqual(eventsForViewer(a.before, gmV).filter((e) => e.type === 'blindSpotUsed').map((e) => e.data), [{ target: edge(a.before), found: false }]);
  assert.deepEqual(eventsForViewer(b.before, gmV).filter((e) => e.type === 'blindSpotUsed').map((e) => e.data), [{ target: edge(b.before), found: true }]);
  // the admin gets only the target
  for (const x of [a, b]) assert.deepEqual(eventsForViewer(x.before, adminV).filter((e) => e.type === 'blindSpotUsed').map((e) => e.data), [{ target: edge(x.before) }]);
  assert.equal(b.snaps[blindSnap]!.admin, a.snaps[blindSnap]!.admin, 'admin view is identical with and without a probe');
  // everything else about the GM view is the same, `found` apart
  for (const p of diff(JSON.parse(a.snaps[blindSnap]!.gm), JSON.parse(b.snaps[blindSnap]!.gm))) assert.equal(p, 'events[].data.found');
  // the players' views and events are identical once the blindSpot has removed the probe (they already knew of it; the result stays with the GM)
  for (const seat of [0, 1]) {
    assert.equal(JSON.stringify(viewFor(b.before, pV(seat))), JSON.stringify(viewFor(a.before, pV(seat))), `seat ${seat}`);
    assert.ok(!JSON.stringify(viewFor(b.before, pV(seat))).includes('found'));
  }
});

// ---------------------------------------------------------------- 4. targeted: concealed decoys, lobby, early states

test('players never see a Red Herring snag\'s identity until the resolution after it has finished, and then they do', () => {
  // build the GM turn directly: one queued fix, a redHerring snag on the same asset
  for (const defId of ['forgotten-dns-record', 'misleading-status-page']) {
    let s = structuredClone(started(2));
    s.phase = 'gm_turn';
    s.turnIndex = s.turnOrder.length;
    s.gm.stars = 20;
    s.gm.hand = [card('g905', defId)];
    const target = edge(s);
    s.queue.push({ qid: 'abcd0001', seat: 0, card: card('p905', 'synthetic-monitor'), target, mods: [] });
    s.gmQueueOrder = ['abcd0001'];
    s = step(base, s, GM, { t: 'gmSnag', iid: 'g905', target });
    for (const seat of [0, 1]) {
      const v = viewFor(s, pV(seat));
      const row = v.assets.find((a) => a.id === target)!.snags[0]!;
      assert.deepEqual([row.iid, row.defId, row.snagPower, row.remaining, row.domain], ['g905', 'hidden', [0, 0], 0, 'any']);
      assert.ok(!JSON.stringify(v).includes(defId), `${defId} is named in the players' view`);
      assert.ok(eventsForViewer(s, pV(seat)).every((e) => e.type !== 'snagPlaced' || e.data.card === 'hidden'));
    }
    assert.ok(JSON.stringify(viewFor(s, gmV)).includes(defId), 'the GM knows its own decoy');
    s = step(base, s, GM, { t: 'gmEndTurn' }, 22);
    for (const seat of [0, 1]) {
      const v = viewFor(s, pV(seat));
      const rows = v.assets.find((a) => a.id === target)!.snags;
      if (rows.length > 0) assert.equal(rows[0]!.defId, defId, 'after the resolution the players see what it was');
      assert.ok(v.events.some((e) => e.type === 'redHerringRevealed' && e.data.card === defId));
    }
  }
});

test('lobby: nobody but the seat itself learns a hero before the game starts; the GM gets seat numbers only', () => {
  let s = createGame({ type: 'open', maxSeats: 20, difficulty: 'beginner', roundCap: 10, gmHero: testHero('gm'), gmDeck: testDeck('gm') }, base);
  for (let i = 0; i < 3; i++) s = step(base, s, SYS, { t: 'join', hero: testHero('player', i), deck: testDeck('player', testHero('player', i)) });
  for (const v of [gmV, adminV]) {
    const json = JSON.stringify(viewFor(s, v));
    for (const x of s.seats) assert.ok(!json.includes(`"${x.hero}"`), `${v.kind} sees ${x.hero} in the lobby`);
    assert.ok(!json.includes('"hand"'));
  }
});

test('hidden things the engine keeps: a probe on a restored asset is dropped, and no view reads a stale one', () => {
  const s = structuredClone(started(2));
  const a = s.assets.find((x) => x.zone === 'edge')!;
  a.probe = true;
  for (const v of [gmV, adminV]) assert.ok(!JSON.stringify(viewFor(s, v)).includes('probe'));
  assert.equal(viewFor(s, pV(0)).assets.find((x) => x.id === a.id)!.probe, true);
});
