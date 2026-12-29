// The network map: four zones from the internet edge inwards, sites as tiles, links as curved cables.
// Everything a player needs is drawn, not written: the faults bar, snag count, queued fixes, a lock on
// sites out of reach, a green tick on the ones back online, and while a card is chosen, the odds on every site.
import { s } from './dom.ts';
import { appendShapes, DOMAIN_ICON } from './icons.ts';
import type { IconName } from './icons.ts';
import type { GameView } from '../rules/views.ts';
import { DOMAIN_LABEL, ZONE_LABEL, range } from './cards.ts';

type Asset = GameView['assets'][number];
const ZONES = ['edge', 'access', 'distribution', 'core'] as const;
const ZONE_ICON: Record<string, IconName> = { edge: 'globe', access: 'link', distribution: 'server', core: 'bolt' };
export const DOMAIN_COLOUR: Record<string, string> = {
  web: '#4da3ff', routing: '#38d39f', addressing: '#b58cff', wireless: '#ff8a65', cloud: '#5fd0e6', cabling: '#ff6b81',
};
const W = 178, H = 96, GX = 58, GY = 26, TOP = 58, PAD = 14;

export interface SvgOpts {
  reachable: Set<string>;
  /** Assets that can be clicked right now (targeting). */
  pickable: Set<string>;
  onPick: (id: string) => void;
  /** Text on a chip above a pickable asset, e.g. "62% · 10–20". */
  chips?: Map<string, string>;
  /** Queued fixes per asset (shown as a wrench badge). */
  incoming?: Map<string, number>;
  /** Assets hit or missed in the latest resolution: they flash. */
  hit?: Set<string>;
  missed?: Set<string>;
  /** Grey out and lock assets out of reach (the player view). */
  showLocks?: boolean;
}

function iconAt(parent: SVGElement, name: IconName, x: number, y: number, size: number, cls: string): void {
  const g = s('g', { transform: `translate(${x},${y}) scale(${size / 24})`, class: `svg-ico ${cls}`, fill: 'none', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  appendShapes(g, name);
  parent.append(g);
}

/** The bar shows faults left, so a full bar is bad news and a short one is nearly fixed. */
const hpClass = (pct: number): string => pct > 0.6 ? 'bad' : pct > 0.3 ? 'warn' : 'ok';

export function networkSvg(v: GameView, o: SvgOpts): SVGElement {
  const byZone = new Map<string, Asset[]>(ZONES.map((z) => [z, []]));
  for (const a of v.assets) byZone.get(a.zone)?.push(a);
  let maxRows = 1;
  for (const list of byZone.values()) maxRows = Math.max(maxRows, list.length);
  const colX = (zi: number) => PAD + zi * (W + GX);
  const height = TOP + maxRows * (H + GY) + PAD;
  const pos = new Map<string, { x: number; y: number }>();
  ZONES.forEach((z, zi) => {
    const list = byZone.get(z)!;
    const offset = ((maxRows - list.length) * (H + GY)) / 2; // centre short columns
    list.forEach((a, i) => pos.set(a.id, { x: colX(zi), y: TOP + offset + i * (H + GY) }));
  });
  const width = PAD * 2 + ZONES.length * (W + GX) - GX;
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, class: 'net', role: 'img', 'aria-label': 'Network map', testid: 'network' });

  // defs: glow filter and zone gradients
  const defs = s('defs');
  const glow = s('filter', { id: 'glow', x: '-30%', y: '-30%', width: '160%', height: '160%' });
  glow.append(s('feGaussianBlur', { stdDeviation: 4, result: 'b' }));
  const merge = s('feMerge');
  merge.append(s('feMergeNode', { in: 'b' }), s('feMergeNode', { in: 'SourceGraphic' }));
  glow.append(merge);
  defs.append(glow);
  ZONES.forEach((z, zi) => {
    const grad = s('linearGradient', { id: `zg-${z}`, x1: 0, y1: 0, x2: 0, y2: 1 });
    grad.append(s('stop', { offset: '0%', 'stop-color': ['#1b3b7a', '#2a2f74', '#3a2468', '#4a1c3c'][zi], 'stop-opacity': 0.55 }),
      s('stop', { offset: '100%', 'stop-color': '#0a1330', 'stop-opacity': 0.1 }));
    defs.append(grad);
  });
  svg.append(defs);

  // zone bands
  ZONES.forEach((z, zi) => {
    const x = colX(zi) - 12;
    svg.append(s('rect', { x, y: 6, width: W + 24, height: height - 12, rx: 16, fill: `url(#zg-${z})`, class: 'zone-band' }));
    const lab = s('g', { class: 'zone-label' });
    iconAt(lab, ZONE_ICON[z]!, x + 14, 16, 16, 'zone-ico');
    lab.append(s('text', { x: x + 38, y: 29 }, ZONE_LABEL[z]));
    svg.append(lab);
  });

  // cables
  const down = new Set(v.assets.filter((a) => a.restored).map((a) => a.id));
  for (const [x, y] of v.links) {
    const a = pos.get(x), b = pos.get(y);
    if (!a || !b) continue;
    const [l, r] = a.x <= b.x ? [a, b] : [b, a];
    const x1 = l.x + W, y1 = l.y + H / 2, x2 = r.x, y2 = r.y + H / 2;
    const mid = (x1 + x2) / 2;
    const live = down.has(x) || down.has(y);
    svg.append(s('path', { d: `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`, class: `cable ${live ? 'live' : ''}` }));
  }

  for (const a of v.assets) {
    const p = pos.get(a.id)!;
    const pick = o.pickable.has(a.id);
    const reach = o.reachable.has(a.id);
    const locked = o.showLocks && !reach && !a.restored;
    const pct = a.maxHp > 0 ? Math.max(0, Math.min(1, a.hp / a.maxHp)) : 0;
    const col = DOMAIN_COLOUR[a.domain] ?? '#888';
    const gemKnown = a.gem === true || a.check?.gem === true;
    const flash = o.hit?.has(a.id) ? 'flash-hit' : o.missed?.has(a.id) ? 'flash-miss' : '';
    const g = s('g', {
      class: `node ${a.restored ? 'down' : ''} ${reach ? 'reach' : ''} ${pick ? 'pick' : ''} ${locked ? 'locked' : ''} ${flash}`,
      transform: `translate(${p.x},${p.y})`, testid: pick ? 'asset-pick' : 'asset', 'data-asset': a.id,
      tabindex: pick ? 0 : undefined, role: pick ? 'button' : undefined,
      'aria-label': `${a.name}, ${DOMAIN_LABEL[a.domain]}, ${a.hp} of ${a.maxHp} faults left${a.restored ? ', back online' : ''}${a.probe ? ', probe in place' : ''}${locked ? ', out of reach' : ''}`,
    });
    if (pick) {
      g.addEventListener('click', () => o.onPick(a.id));
      g.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') o.onPick(a.id); });
    }
    g.append(s('title', null, `${a.name} · ${DOMAIN_LABEL[a.domain]} · ${a.hp}/${a.maxHp} faults left${a.snags.length ? ` · ${a.snags.length} snag${a.snags.length === 1 ? '' : 's'}` : ''}${a.lockedIn.length ? ` · locked in: ${a.lockedIn.map((d) => DOMAIN_LABEL[d] ?? d).join(', ')} (no good-match bonus)` : ''}${a.check?.snagPower ? ` · SNAG ${range(a.check.snagPower)}` : ''}`));
    if (pick) g.append(s('rect', { x: -4, y: -4, width: W + 8, height: H + 8, rx: 16, class: 'pick-halo', filter: 'url(#glow)' }));
    g.append(s('rect', { width: W, height: H, rx: 12, class: 'node-box', style: `--dc:${col}` }));
    g.append(s('rect', { width: W, height: 4, rx: 2, fill: col, class: 'node-stripe' }));
    // domain orb
    g.append(s('circle', { cx: 28, cy: 32, r: 18, fill: col, 'fill-opacity': 0.18, stroke: col, 'stroke-width': 1.5 }));
    iconAt(g, DOMAIN_ICON[a.domain] ?? 'server', 17, 21, 22, 'orb-ico');
    g.lastElementChild!.setAttribute('stroke', col);
    g.append(s('text', { x: 54, y: 28, class: 'node-name' }, a.name.length > 16 ? `${a.name.slice(0, 15)}…` : a.name));
    g.append(s('text', { x: 54, y: 44, class: 'node-sub' }, `${DOMAIN_LABEL[a.domain]}${a.check?.snagPower ? ` · SNAG ${range(a.check.snagPower)}` : ''}`));
    // faults bar
    g.append(s('rect', { x: 12, y: 58, width: W - 24, height: 9, rx: 4.5, class: 'hp-back' }));
    if (pct > 0) g.append(s('rect', { x: 12, y: 58, width: Math.max(9, Math.round((W - 24) * pct)), height: 9, rx: 4.5, class: `hp-fill ${hpClass(pct)}` }));
    g.append(s('text', { x: 12, y: 85, class: 'node-hp' }, `${a.hp}/${a.maxHp}`));
    // snags and queued fixes
    let bx = W - 12;
    const inc = o.incoming?.get(a.id) ?? 0;
    if (inc > 0) {
      bx -= 34;
      const b = s('g', { class: 'badge incoming', transform: `translate(${bx},72)` });
      b.append(s('rect', { width: 34, height: 18, rx: 9 }));
      iconAt(b, 'wrench', 4, 3, 12, 'b-ico');
      b.append(s('text', { x: 20, y: 13 }, String(inc)));
      g.append(b);
    }
    if (a.snags.length > 0) {
      bx -= 38;
      const b = s('g', { class: 'badge shields', transform: `translate(${bx},72)` });
      b.append(s('rect', { width: 34, height: 18, rx: 9 }));
      iconAt(b, 'warn', 4, 3, 12, 'b-ico');
      b.append(s('text', { x: 20, y: 13 }, String(a.snags.length)));
      g.append(b);
    }
    if (a.lockedIn.length > 0 && !a.restored) { // public: vendor lock-in ends the good-match bonus for good
      bx -= 38;
      const b = s('g', { class: 'badge lockedIn', testid: 'lockedIn', transform: `translate(${bx},72)` });
      b.append(s('title', null, `Locked in (${a.lockedIn.map((d) => DOMAIN_LABEL[d] ?? d).join(', ')}): fixes of that domain get no good-match bonus here`), s('rect', { width: 34, height: 18, rx: 9 }));
      iconAt(b, 'lock', 4, 3, 12, 'b-ico');
      b.append(s('text', { x: 20, y: 13 }, String(a.lockedIn.length)));
      g.append(b);
    }
    if (a.probe && !a.restored) { // players only: your probe, +FIX for the next fixes here
      const fm = s('g', { class: 'probe-mark', testid: 'probe', transform: 'translate(-10,-10)' });
      fm.append(s('title', null, 'Probe: your fixes on this site get extra FIX until the Game Master blinds it'), s('circle', { cx: 12, cy: 12, r: 13, class: 'probe-bg' }));
      iconAt(fm, 'pulse', 4, 4, 16, 'probe-ico');
      g.append(fm);
    }
    if (gemKnown) { // a gem badge on the top-right corner
      const gm = s('g', { class: 'gem-mark', testid: 'gem', transform: `translate(${W - 18},-12)` });
      gm.append(s('circle', { cx: 14, cy: 14, r: 15, class: 'gem-bg' }));
      iconAt(gm, 'gem', 3, 3, 22, 'gem-ico');
      g.append(gm);
    } else if (a.check?.gem === false) {
      g.append(s('text', { x: W / 2 + 6, y: 85, class: 'node-sub nogem', 'text-anchor': 'middle' }, 'no Gem'));
    }
    if (a.restored) {
      g.append(s('rect', { width: W, height: H, rx: 12, class: 'down-veil' }));
      iconAt(g, 'check', W / 2 - 16, H / 2 - 22, 32, 'online-ico');
      g.append(s('text', { x: W / 2, y: H / 2 + 28, class: 'online', 'text-anchor': 'middle' }, 'ONLINE'));
    } else if (locked) {
      g.append(s('circle', { cx: 40, cy: 44, r: 9, class: 'lock-bg' }));
      iconAt(g, 'lock', 33, 37, 14, 'lock-ico');
    }
    const chip = o.chips?.get(a.id);
    if (pick && chip) {
      const cw = Math.max(70, chip.length * 7.2 + 18);
      const c = s('g', { class: 'odds', transform: `translate(${W / 2 - cw / 2},-16)`, testid: 'odds' });
      c.append(s('rect', { width: cw, height: 24, rx: 12 }), s('text', { x: cw / 2, y: 16, 'text-anchor': 'middle' }, chip));
      g.append(c);
    }
    svg.append(g);
  }
  return svg;
}
