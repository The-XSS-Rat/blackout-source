// API-level hidden-information check (A §11.4, reduced): a 3-player + GM game over HTTP and WS; nothing the GM's account
// received before the end may carry what only players may know, and players never learn where the Gem is by default.
// The GM side is an ALLOW-list: only event types the engine catalogue gives an `all` or `gm` part may reach it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason } from './pg.ts';
import { deps, setup } from './gameHarness.ts';
import type { User } from './gameHarness.ts';
import { connect, sleep } from './wsHelpers.ts';
import { EVENT_TYPES } from '../../src/rules/events.ts';
import type { EventType, GameEvent } from '../../src/rules/events.ts';

const skip = await skipReason();
type T = Awaited<ReturnType<typeof setup>>;
let n = 0;
const key = () => `x-${++n}-${Math.random().toString(36).slice(2)}`;

// The event types with an `all` or `gm` part, taken from the catalogue's own type: `satisfies Record<...>` fails to compile when the
// catalogue gains or loses such an event, so this list cannot drift. Everything else is players-only.
type GmVisible = Extract<GameEvent, { all: object } | { gm: object }>['type'];
const GM_MAY_SEE = {
  joined: true, left: true, started: true, turnBegan: true, turnEnded: true, turnTimedOut: true, seatBack: true, gmTurnBegan: true, snagPlaced: true, infraInstalled: true, gmHeroActiveUsed: true,
  fixCountered: true, fixRolledBack: true, fixFrozen: true, blindSpotUsed: true, assetRepaired: true, gmResourceUsed: true, gmCombined: true, gmReleased: true, gmTurnEnded: true, gmTimedOut: true,
  fixResolved: true, fixCancelled: true, paused: true, resumed: true, gameEnded: true,
} as const satisfies Record<GmVisible, true>;
const ALLOW = new Set<string>(Object.keys(GM_MAY_SEE));
const PLAYERS_ONLY = EVENT_TYPES.filter((t: EventType) => !ALLOW.has(t));
assert.ok(PLAYERS_ONLY.includes('probePlaced'), 'a probe is never announced to the GM'); // Probe (Task 8)
assert.ok(PLAYERS_ONLY.includes('redHerringRevealed'), 'the GM already knows its own decoys');

const playerHeroes = [...deps.content.heroes.values()].filter((h) => h.side === 'player').map((h) => h.id);

function keysDeep(v: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysDeep(x, out); }
  return out;
}

/** Everything that must be absent from a GM-side payload before the end reveal. */
function assertGmSafe(label: string, payloads: unknown[]) {
  for (const p of payloads) {
    const text = JSON.stringify(p);
    assert.ok(!/"p\d+"/.test(text), `${label}: player card iid`);
    for (const h of playerHeroes) assert.ok(!text.includes(`"${h}"`), `${label}: player hero ${h}`);
    for (const k of ['"hand"', '"trades"', '"probe"', '"stars"', '"check"', '"gear"', '"activeUsed"', '"fired"', '"pendingStars"', '"deck"', '"discard"']) assert.ok(!text.includes(k), `${label}: ${k}`);
    const view = (p as any).view ?? p;
    // a queue row's `mods` is the GM's own counters only (engine design); any other source would reveal a player's hand
    for (const row of view.queue ?? []) {
      assert.ok(!keysDeep(row).has('seat'), `${label}: seat in queue row`);
      for (const m of row.mods ?? []) assert.equal(m.src, 'counter', `${label}: modifier source ${m.src}`);
    }
    for (const e of [...(view.events ?? []), ...((p as any).events ?? [])]) {
      assert.ok(ALLOW.has(e.type), `${label}: event type ${e.type} is not on the GM allow-list`);
      assert.ok(!PLAYERS_ONLY.includes(e.type), `${label}: players-only event ${e.type}`);
      if (/^fix/.test(e.type)) assert.ok(!keysDeep(e.data).has('seat'), `${label}: seat in ${e.type}`);
      if (e.type === 'fixResolved') assert.deepEqual(Object.keys(e.data.bonus).sort(), ['fixPower', 'dmg'].sort(), `${label}: bonus is a plain total`);
    }
  }
}

async function get(t: T, u: User, gameId: string) {
  const r = await fetch(`${t.base}/api/games/${gameId}`, { headers: { cookie: u.cookie } });
  return { status: r.status, body: await r.json() as any };
}

async function playTurn(t: T, gameId: string, p: User, seat: number, extra: { trade?: { from: User; give: string[]; take: string[]; to: number } }) {
  const q = await t.call(p, `/api/games/${gameId}/quiz`, {});
  assert.equal(q.status, 200, JSON.stringify(q.body));
  if (q.body.questionId) {
    const bank = deps.quiz.byId.get(q.body.questionId)!;
    await t.call(p, `/api/games/${gameId}/quiz/answer`, { questionId: q.body.questionId, choice: q.body.options.indexOf(bank.options[bank.answer]) });
  }
  const act = (action: object) => t.call(p, `/api/games/${gameId}/actions`, { key: key(), action });
  const view = (await get(t, p, gameId)).body.view;
  const hand: { iid: string }[] = view.seats[seat].hand;
  const assets: { id: string }[] = view.assets;
  // queue one fix: first card/target pair the engine accepts (a refusal rolls back, so trying is harmless)
  let queued = false;
  for (const c of hand) { for (const a of assets) { if ((await act({ t: 'queueFix', iid: c.iid, target: a.id })).status === 200) { queued = true; break; } } if (queued) break; }
  assert.ok(queued, 'a player could queue a fix');
  // over the hand limit after drawing: release cards until the turn can end
  let ended = (await act({ t: 'endTurn' })).status === 200;
  for (let k = 0; !ended && k < 8; k++) {
    const hv = (await get(t, p, gameId)).body.view.seats[seat].hand as { iid: string }[];
    await act({ t: 'release', iids: [hv[hv.length - 1]!.iid] });
    ended = (await act({ t: 'endTurn' })).status === 200;
  }
  assert.ok(ended, 'turn ended');
}

test('GM never receives player-only data over HTTP or WS; players never get the Gem', { skip }, async () => {
  const t = await setup();
  try {
    const gm = await t.user('CoachCarl', ['coach']);
    const g = await t.call(gm, '/api/games', { type: 'open', maxSeats: 4, difficulty: 'beginner', roundCap: 2, turnHours: 24, gmHero: 'the-tangled-core' });
    const gameId = g.body.gameId as string;
    const code = ((await t.call(gm, `/api/games/${gameId}/invites`, { uses: 5, expiresDays: 7 })).body.url as string).split('/join/')[1]!;
    const players: User[] = [];
    for (const [i, hero] of ['service-engineer', 'service-engineer', 'service-engineer'].entries()) {
      const p = await t.user(`Player${i}`, ['free']);
      assert.equal((await t.call(p, `/api/invites/${code}/join`, { hero })).status, 200);
      players.push(p);
    }
    assert.equal((await t.call(gm, `/api/games/${gameId}/start`, {})).status, 200);

    const gmA = await connect(t.base, gm), gmB = await connect(t.base, gm); // two GM sockets in parallel
    const pls = await Promise.all(players.map((p) => connect(t.base, p)));
    for (const c of [gmA, gmB, ...pls]) c.sub(gameId);
    for (const c of [gmA, gmB, ...pls]) await c.waitFor((m) => m.t === 'view');

    const gmHttp: unknown[] = [], playerHttp: unknown[] = [];
    const poll = async () => { gmHttp.push((await get(t, gm, gameId)).body); for (const p of players) playerHttp.push((await get(t, p, gameId)).body); };
    // chat is public: the GM sees it, and it never carries game state
    await t.call(players[0]!, `/api/games/${gameId}/chat`, { body: 'good luck all' });

    for (let rot = 1; rot <= 2; rot++) {
      for (let i = 0; i < 3; i++) {
        const st = (await t.stored(gameId)).state;
        const seat = st.turnOrder[st.turnIndex] as number;
        let trade;
        if (rot === 1 && i === 0) { /* proposed below, off turn, by the next seat */ }
        await playTurn(t, gameId, players[seat]!, seat, { trade });
        if (rot === 1 && i === 0) { // a trade proposal by another seat while the turn moves on
          const cur = (await t.stored(gameId)).state;
          const a = cur.seats[(seat + 1) % 3], b = cur.seats[(seat + 2) % 3];
          const body = (to: number | string) => ({ key: key(), action: { t: 'proposeTrade', to, give: [a.hand[0].iid], take: [b.hand[0].iid] } });
          const r = await t.call(players[(seat + 1) % 3]!, `/api/games/${gameId}/actions`, body((seat + 2) % 3));
          assert.equal(r.status, 200, JSON.stringify(r.body));
        }
        await poll();
      }
      // GM turn: snag if a card and target fit, then end
      const gv = (await get(t, gm, gameId)).body.view;
      assert.equal(gv.phase, 'gm_turn');
      let acted = false;
      for (const c of gv.gmHand) { for (const a of gv.assets) { const r = await t.call(gm, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'gmSnag', iid: c.iid, target: a.id } }); if (r.status === 200) { gmHttp.push(r.body); acted = true; break; } } if (acted) break; }
      await poll();
      const end = await t.call(gm, `/api/games/${gameId}/actions`, { key: key(), action: { t: 'gmEndTurn' } });
      assert.equal(end.status, 200, JSON.stringify(end.body));
      if (rot < 2) gmHttp.push(end.body);
      await sleep(150);
      if (rot < 2) await poll();
    }
    // the last GM end ended the game: everything captured up to the final push is checked below
    const ended = (await t.stored(gameId)).state.phase === 'ended';
    assert.ok(ended, 'game reached its end');
    await sleep(200);

    // GM streams: everything before the first view frame that shows the ended phase (the end-reveal payloads that follow are the only ones skipped)
    const beforeEnd = (c: { msgs: any[] }) => { const i = c.msgs.findIndex((m) => m.t === 'view' && m.view.phase === 'ended'); return i < 0 ? c.msgs : c.msgs.slice(0, i); };
    assert.ok(gmA.msgs.some((m) => m.t === 'view' && m.view.phase === 'ended'), 'GM socket received the end');
    const gmWs = beforeEnd(gmA), gmWs2 = beforeEnd(gmB);
    assert.ok(gmWs.length >= 4 && gmWs2.length >= 4);
    assertGmSafe('gm socket A', gmWs);
    assertGmSafe('gm socket B', gmWs2);
    assertGmSafe('gm http', gmHttp.filter((b: any) => (b.view ?? b).phase !== 'ended'));
    assert.ok(gmHttp.length >= 8);
    // coverage: the GM did see queued fixes, and the players did see the trade
    assert.ok(gmWs.some((m) => m.t === 'view' && m.view.queue.length > 0), 'GM saw a queue');
    assert.ok(pls.some((c) => c.msgs.some((m) => m.t === 'events' && m.events.some((e: any) => e.type === 'tradeProposed'))), 'players saw the trade');
    assert.ok(gmWs.some((m) => m.t === 'events' && m.events.some((e: any) => e.type === 'fixResolved')), 'the GM stream held resolution events, so the allow-list scan had something to check');
    // players: never "gem":true before the end (no check was used)
    for (const [i, c] of pls.entries()) {
      for (const m of beforeEnd(c)) assert.ok(!JSON.stringify(m).includes('"gem":true'), `player ${i} socket learned the Gem`);
    }
    for (const b of playerHttp) if (((b as any).view).phase !== 'ended') assert.ok(!JSON.stringify(b).includes('"gem":true'), 'player http learned the Gem');
    // an admin outside the game: admin view, never hands, heroes or trades, even after the end
    const admin = await t.user('Admin1', ['admin']);
    assert.equal((await get(t, admin, gameId)).status, 404); // the normal route is not the admin view
    const av = { status: 0, body: null as any };
    const ar = await fetch(`${t.base}/api/admin/games/${gameId}`, { headers: { cookie: admin.cookie } });
    av.status = ar.status; av.body = await ar.json();
    assert.equal(av.status, 200);
    const text = JSON.stringify(av.body.view);
    assert.ok(!/"p\d+"/.test(text) && !text.includes('"hand"') && !text.includes('"trades"'));
    for (const h of playerHeroes) assert.ok(!text.includes(`"${h}"`), `admin saw hero ${h}`);
    for (const c of [gmA, gmB, ...pls]) c.close();
  } finally { await t.close(); }
});

test('hidden player actions send the GM no frame at all: trade proposal, combine, release (frame count and bytes)', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(3);
    const cg = await connect(t.base, gm);
    cg.sub(gameId);
    await cg.waitFor((m) => m.t === 'view');
    const on = await t.onTurnSeat(gameId);
    const q = await t.call(players[on]!, `/api/games/${gameId}/quiz`, {});
    if (q.body.questionId) {
      const bank = deps.quiz.byId.get(q.body.questionId)!;
      await t.call(players[on]!, `/api/games/${gameId}/quiz/answer`, { questionId: q.body.questionId, choice: q.body.options.indexOf(bank.options[bank.answer]) });
    }
    await sleep(250);
    // give the seat on turn the parts of a starter recipe (the live game uses crypto dice, so this stands in for a same-seed twin run)
    const recipe = [...deps.content.recipes.values()].find((r) => r.side === 'player')!;
    const st = (await t.stored(gameId)).state;
    const hand = [...st.seats[on].hand, ...recipe.parts.map((defId, i) => ({ iid: `p90${i}`, defId }))];
    await t.db.pool.query(`UPDATE game_state SET state = jsonb_set(state, $2::text[], $3::jsonb) WHERE game_id = $1`, [gameId, ['seats', String(on), 'hand'], JSON.stringify(hand)]);
    const snapshot = () => ({ count: cg.raw.length, bytes: cg.raw.join('\n') });
    const before = snapshot();
    const act = (u: User, action: object) => t.call(u, `/api/games/${gameId}/actions`, { key: key(), action });

    // 1. an off-turn trade proposal by another seat
    const other = (on + 1) % 3, target = (on + 2) % 3;
    const hands = (await t.stored(gameId)).state.seats;
    const r1 = await act(players[other]!, { t: 'proposeTrade', to: target, give: [hands[other].hand[0].iid], take: [hands[target].hand[0].iid] });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    // 2. the seat on turn combines the recipe
    const r2 = await act(players[on]!, { t: 'combine', recipe: recipe.id, parts: recipe.parts.map((_, i) => `p90${i}`) });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    // 3. and releases a card
    const mine = (await t.stored(gameId)).state.seats[on].hand as { iid: string }[];
    const r3 = await act(players[on]!, { t: 'release', iids: [mine[mine.length - 1]!.iid] });
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    await sleep(400);
    const after = snapshot();
    assert.equal(after.count - before.count, 0, 'the GM socket received frames during the hidden window');
    assert.equal(after.bytes, before.bytes);
    cg.close();
  } finally { await t.close(); }
});

test('GM tools over the wire: a redHerring snag stays hidden from players, a Blind Spot tells only the GM, a rollback is public', { skip }, async () => {
  const t = await setup();
  try {
    const { gm, players, gameId } = await t.startedGame(3);
    const [gmC, ...plC] = await Promise.all([connect(t.base, gm), ...players.map((p) => connect(t.base, p))]);
    for (const c of [gmC!, ...plC]) c.sub(gameId);
    for (const c of [gmC!, ...plC]) await c.waitFor((m) => m.t === 'view');
    // a hand-built GM turn: a queued fix, a probe, and the GM's tool cards
    const st = (await t.stored(gameId)).state;
    const asset: string = st.assets.find((a: any) => a.zone === 'access').id;
    const hand = [{ iid: 'g901', defId: 'forgotten-dns-record' }, { iid: 'g902', defId: 'monitoring-blind-spot' }, { iid: 'g903', defId: 'change-rollback' }];
    const q = [{ qid: 'q900', seat: 1, card: { iid: 'p900', defId: 'purge-the-cache' }, target: 'edge-x', mods: [{ src: 'gear', fixPower: 10 }] }];
    q[0]!.target = st.assets.find((a: any) => a.zone === 'edge').id;
    await t.db.pool.query(
      `UPDATE game_state SET state = jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(state, '{phase}', '"gm_turn"'), '{turnIndex}', to_jsonb(jsonb_array_length(state->'turnOrder'))),
        '{gm,hand}', $2::jsonb), '{gm,stars}', '20'), '{queue}', $3::jsonb), '{gmQueueOrder}', '["q900"]') WHERE game_id = $1`, [gameId, JSON.stringify(hand), JSON.stringify(q)]);
    await t.db.pool.query(
      `UPDATE game_state SET state = jsonb_set(state, '{assets}', (SELECT jsonb_agg(CASE WHEN a->>'id' = $2 THEN jsonb_set(a, '{probe}', 'true') ELSE a END) FROM jsonb_array_elements(state->'assets') a)) WHERE game_id = $1`, [gameId, asset]);
    const act = (action: object) => t.call(gm, `/api/games/${gameId}/actions`, { key: key(), action });
    const mark = plC.map((c) => c.raw.length);
    const gmMark = gmC!.raw.length;
    assert.equal((await act({ t: 'gmSnag', iid: 'g901', target: asset })).status, 200);
    assert.equal((await act({ t: 'gmBlindSpot', iid: 'g902', target: asset })).status, 200);
    assert.equal((await act({ t: 'gmRollback', iid: 'g903', qid: 'q900' })).status, 200);
    await sleep(300);
    // players saw the decoy as 'hidden', the blindSpot without its result, and the rollback
    for (const [i, c] of plC.entries()) {
      const text = c.raw.slice(mark[i]).join('\n');
      assert.ok(text.includes('fixRolledBack'), `player ${i} saw the rollback`);
      assert.ok(text.includes('blindSpotUsed'), `player ${i} saw where the Blind Spot looked`);
      assert.ok(!text.includes('forgotten-dns-record'), `player ${i} learned the decoy`);
      assert.ok(!text.includes('"found"'), `player ${i} learned the blindSpot result`);
      assert.ok(text.includes('"hidden"'));
    }
    const gmText = gmC!.raw.slice(gmMark).join('\n');
    assert.ok(gmText.includes('forgotten-dns-record') && gmText.includes('"found":true'));
    assert.ok(!gmText.includes('"probe"') && !gmText.includes('"gear"') && !gmText.includes('"mods":[{"src":"gear"'));
    // the first resolution after the placement ends: the decoy is revealed to the players
    assert.equal((await act({ t: 'gmEndTurn' })).status, 200);
    await sleep(300);
    for (const [i, c] of plC.entries()) assert.ok(c.raw.slice(mark[i]).join('\n').includes('redHerringRevealed'), `player ${i} saw the reveal`);
    assert.ok(!gmC!.raw.slice(gmMark).join('\n').includes('redHerringRevealed'));
    for (const c of [gmC!, ...plC]) c.close();
  } finally { await t.close(); }
});
