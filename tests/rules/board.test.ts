import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice } from '../../src/rules/dice.ts';
import {
  pickTemplate,
  buildBoard,
  reachable,
  type AssetState,
} from '../../src/rules/board.ts';
import type { BoardTemplate, Domain, Zone } from '../../src/rules/types.ts';
import { testBalance, testContent } from '../helpers.ts';

const content = testContent();
const boards = content.boards;

test('pickTemplate: chooses the template covering the player count', () => {
  assert.equal(pickTemplate(boards, 3).id, 'small');
  assert.equal(pickTemplate(boards, 6).id, 'large');
  assert.equal(pickTemplate(boards, 20).id, 'large');
});

test('pickTemplate: throws when no template covers the player count', () => {
  assert.throws(() => pickTemplate(boards, 21), /no_template/);
});

const GM_COLOURS: Domain[] = ['web', 'routing', 'addressing'];
const build = (t: BoardTemplate, seed: number, gemZone?: Zone, players = 6, colours: Domain[] = GM_COLOURS): AssetState[] =>
  buildBoard(t, players, 'intermediate', colours, gemZone, testBalance(), seededDice(seed), content.assetNames);

test('the Gem is never edge and is in a GM colour', () => {
  for (const t of boards) {
    for (let seed = 1; seed <= 300; seed++) {
      const assets = build(t, seed);
      const gemmed = assets.filter((a) => a.gem);
      assert.equal(gemmed.length, 1, `${t.id} seed ${seed}`);
      assert.notEqual(gemmed[0]!.zone, 'edge', `${t.id} seed ${seed}`);
      assert.ok(GM_COLOURS.includes(gemmed[0]!.domain), `${t.id} seed ${seed}`);
    }
  }
});

test('at least half the assets are in GM colours', () => {
  for (const t of boards) {
    for (let seed = 1; seed <= 300; seed++) {
      const assets = build(t, seed);
      const n = assets.filter((a) => GM_COLOURS.includes(a.domain)).length;
      assert.ok(n >= Math.ceil(assets.length / 2), `${t.id} seed ${seed}: ${n}/${assets.length}`);
    }
  }
});

test('gemZone puts the Gem in that zone', () => {
  for (const t of boards) {
    for (const z of ['access', 'distribution', 'core'] as const) {
      for (let seed = 1; seed <= 300; seed++) {
        const gem = build(t, seed, z).find((a) => a.gem)!;
        assert.equal(gem.zone, z, `${t.id} ${z} seed ${seed}`);
      }
    }
  }
});

test('no duplicate names, and each name belongs to its zone and domain', () => {
  for (const t of boards) {
    for (let seed = 1; seed <= 300; seed++) {
      const assets = build(t, seed);
      assert.equal(new Set(assets.map((a) => a.name)).size, assets.length, `${t.id} seed ${seed}`);
      for (const a of assets) {
        assert.ok(content.assetNames[a.zone][a.domain].includes(a.name), `${a.name} in ${a.zone}/${a.domain}`);
      }
    }
  }
});

test('at least two non-edge assets are in GM colours on every board', () => {
  for (const t of boards) {
    for (const z of [undefined, 'access', 'distribution', 'core'] as const) {
      for (let seed = 1; seed <= 300; seed++) {
        const n = build(t, seed, z).filter((a) => a.zone !== 'edge' && GM_COLOURS.includes(a.domain)).length;
        assert.ok(n >= 2, `${t.id} ${z} seed ${seed}: ${n}`);
      }
    }
  }
});

const ALL_Z: Zone[] = ['edge', 'access', 'distribution', 'core'];
const trimmed = (): typeof content.assetNames => {
  const out = structuredClone(content.assetNames);
  for (const z of ALL_Z) for (const d of Object.keys(out[z]) as Domain[]) out[z][d] = out[z][d].slice(0, 2);
  return out;
};

test('names: with two-name lists, names stay unique and any borrowed name comes from the same zone', () => {
  const names = trimmed();
  let borrowed = 0;
  for (const t of boards) {
    for (let seed = 1; seed <= 300; seed++) {
      const assets = buildBoard(t, 6, 'intermediate', ['web'], undefined, testBalance(), seededDice(seed), names);
      assert.equal(new Set(assets.map((a) => a.name)).size, assets.length, `${t.id} seed ${seed}`);
      for (const a of assets) {
        if (names[a.zone][a.domain].includes(a.name)) continue;
        borrowed++;
        assert.ok(Object.values(names[a.zone]).flat().includes(a.name), `${a.name} not in zone ${a.zone}`);
      }
    }
  }
  assert.ok(borrowed > 0, 'the borrow path was never exercised');
});

test('names: when a zone runs out of names the extra one is the first name plus a numeral', () => {
  const names = structuredClone(content.assetNames);
  for (const d of Object.keys(names.edge) as Domain[]) names.edge[d] = ['Alpha', 'Beta'];
  const t: BoardTemplate = {
    ...boards[0]!,
    assets: [
      { id: 'i1', zone: 'edge', baseHp: 10 },
      { id: 'i2', zone: 'edge', baseHp: 10 },
      { id: 'i3', zone: 'edge', baseHp: 10 },
      { id: 'd1', zone: 'access', baseHp: 10 },
      { id: 'c1', zone: 'core', baseHp: 10 },
    ],
  };
  const assets = buildBoard(t, 1, 'intermediate', ['web'], undefined, testBalance(), seededDice(3), names);
  const net = assets.filter((a) => a.zone === 'edge').map((a) => a.name);
  assert.equal(new Set(net).size, 3);
  assert.deepEqual(net.filter((n) => n !== 'Alpha' && n !== 'Beta'), ['Alpha 2']);
});

test('buildBoard: empty GM colours throw bad_gm_colours', () => {
  assert.throws(() => build(boards[0]!, 1, undefined, 6, []), /bad_gm_colours/);
});

test('buildBoard: the Gem slot is random within the zone', () => {
  const t = boards.find((x) => x.id === 'large')!;
  const seen = new Set<string>();
  for (let seed = 1; seed <= 100; seed++) seen.add(build(t, seed, 'access').find((a) => a.gem)!.id);
  assert.deepEqual([...seen].sort(), ['api', 'transfer']);
});

test('buildBoard: new asset fields start empty', () => {
  for (const a of build(boards[0]!, 1)) {
    assert.equal(a.probe, false);
    assert.deepEqual(a.lockedIn, []);
    assert.equal(a.fortify, 0);
  }
});

test('buildBoard: edge gemZone throws', () => {
  assert.throws(() => build(boards[0]!, 1, 'edge'), /bad_gem_zone/);
});

test('buildBoard: scales hp from template baseHp and copies template fields', () => {
  const t = pickTemplate(boards, 20);
  const assets = build(t, 7, undefined, 20);
  assert.equal(assets.length, t.assets.length);
  for (const a of assets) {
    const src = t.assets.find((x) => x.id === a.id)!;
    assert.equal(a.zone, src.zone);
    assert.equal(a.baseHp, src.baseHp);
    assert.equal(a.maxHp, Math.round(src.baseHp * 3.25));
    assert.equal(a.hp, a.maxHp);
    assert.equal(a.restored, false);
    assert.deepEqual(a.snags, []);
  }
});

function state(id: string, zone: AssetState['zone'], over: Partial<AssetState> = {}): AssetState {
  return {
    id,
    name: id,
    zone,
    domain: 'web',
    baseHp: 40,
    maxHp: 40,
    hp: 40,
    gem: false,
    restored: false,
    probe: false,
    lockedIn: [],
    fortify: 0,
    snags: [],
    ...over,
  };
}

const tinyLinks: [string, string][] = [['portal', 'api'], ['api', 'directory']];

test('reachable: at start is the edge assets', () => {
  const assets = [
    state('portal', 'edge'),
    state('api', 'access'),
    state('directory', 'distribution'),
  ];
  assert.deepEqual([...reachable(assets, tinyLinks)].sort(), ['portal']);
});

test('reachable: restoring an edge asset opens its linked neighbour and drops itself', () => {
  const assets = [
    state('portal', 'edge', { restored: true, hp: 0 }),
    state('api', 'access'),
    state('directory', 'distribution'),
  ];
  assert.deepEqual([...reachable(assets, tinyLinks)].sort(), ['api']);
});
