// Line icons drawn as inline SVG (24×24, stroke = currentColor), so they render the same on every device.
// Shapes follow the Lucide icon set (ISC licence). Built with createElementNS only: no markup strings are parsed.
import { s } from './dom.ts';

type Shape = ['path', string] | ['circle', number, number, number] | ['rect', number, number, number, number, number];

const P = (d: string): Shape => ['path', d];
const C = (cx: number, cy: number, r: number): Shape => ['circle', cx, cy, r];
const R = (x: number, y: number, w: number, h: number, rx = 2): Shape => ['rect', x, y, w, h, rx];

export const ICONS = {
  eye: [P('M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z'), C(12, 12, 3)],
  star: [P('M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z')],
  wrench: [P('M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z')],
  bolt: [P('M13 2 3 14h9l-1 8 10-12h-9l1-8z')],
  target: [C(12, 12, 10), C(12, 12, 6), C(12, 12, 2)],
  flame: [P('M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z')],
  globe: [C(12, 12, 10), P('M2 12h20'), P('M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z')],
  code: [P('m16 18 6-6-6-6'), P('m8 6-6 6 6 6')],
  server: [R(2, 2, 20, 8), R(2, 14, 20, 8), P('M6 6h.01'), P('M6 18h.01')],
  user: [P('M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2'), C(12, 7, 4)],
  users: [P('M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'), C(9, 7, 4), P('M22 21v-2a4 4 0 0 0-3-3.87'), P('M16 3.13a4 4 0 0 1 0 7.75')],
  key: [C(7.5, 15.5, 5.5), P('m21 2-9.6 9.6'), P('m15.5 7.5 3 3L22 7l-3-3')],
  cloud: [P('M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z')],
  lock: [R(3, 11, 18, 11), P('M7 11V7a5 5 0 0 1 10 0v4')],
  gem: [P('M6 3h12l4 6-10 13L2 9z'), P('M2 9h20'), P('M12 22 8 9l4-6 4 6z')],
  dice: [R(3, 3, 18, 18, 3), C(8, 8, 1), C(16, 16, 1), C(12, 12, 1), C(16, 8, 1), C(8, 16, 1)],
  swap: [P('M7 16V4'), P('m3 8 4-4 4 4'), P('M17 8v12'), P('m21 16-4 4-4-4')],
  x: [P('M18 6 6 18'), P('m6 6 12 12')],
  check: [P('M20 6 9 17l-5-5')],
  mail: [R(2, 4, 20, 16, 2), P('m22 7-10 6L2 7')],
  info: [C(12, 12, 10), P('M12 16v-4'), P('M12 8h.01')],
  bot: [R(3, 8, 18, 12), P('M12 8V4'), C(12, 3, 1), P('M8 14h.01'), P('M16 14h.01'), P('M9 17h6')],
  master: [P('M2 18h20'), P('M3 18 2 7l5 4 5-7 5 7 5-4-1 11')],
  chat: [P('M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z')],
  list: [P('M8 6h13'), P('M8 12h13'), P('M8 18h13'), P('M3 6h.01'), P('M3 12h.01'), P('M3 18h.01')],
  layers: [P('m12 2 10 5-10 5L2 7z'), P('m2 17 10 5 10-5'), P('m2 12 10 5 10-5')],
  play: [P('M6 3l14 9-14 9z')],
  plus: [P('M12 5v14'), P('M5 12h14')],
  minus: [P('M5 12h14')],
  gear: [C(12, 12, 3), P('M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z')],
  clock: [C(12, 12, 10), P('M12 6v6l4 2')],
  link: [P('M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71'), P('M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71')],
  trophy: [P('M6 9H4.5a2.5 2.5 0 0 1 0-5H6'), P('M18 9h1.5a2.5 2.5 0 0 0 0-5H18'), P('M4 22h16'), P('M10 22v-4.34a2 2 0 0 0-.85-1.63L8 15V4h8v11l-1.15 1.03a2 2 0 0 0-.85 1.63V22'), P('M6 4h12')],
  arrowLeft: [P('m12 19-7-7 7-7'), P('M19 12H5')],
  sparkle: [P('M12 3l1.9 5.8L20 10l-6.1 1.2L12 17l-1.9-5.8L4 10l6.1-1.2z')],
  wifi: [P('M5 12.55a11 11 0 0 1 14.08 0'), P('M1.42 9a16 16 0 0 1 21.16 0'), P('M8.53 16.11a6 6 0 0 1 6.95 0'), P('M12 20h.01')],
  route: [C(6, 19, 3), C(18, 5, 3), P('M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15')],
  tag: [P('M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4z'), P('M7.5 7.5h.01')],
  cable: [P('M12 22v-5'), P('M9 8V2'), P('M15 8V2'), P('M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z')],
  warn: [P('m21.7 18-8-14a2 2 0 0 0-3.5 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z'), P('M12 9v4'), P('M12 17h.01')],
  undo: [P('M3 7v6h6'), P('M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13')],
  pulse: [P('M22 12h-4l-3 9L9 3l-3 9H2')],
  power: [P('M12 2v10'), P('M18.4 6.6a9 9 0 1 1-12.77.04')],
  pin: [P('M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z'), C(12, 10, 3)],
} as const satisfies Record<string, readonly Shape[]>;

export type IconName = keyof typeof ICONS;

/** An icon element (decorative unless a label is given). */
export function icon(name: IconName, opts: { size?: number; cls?: string; label?: string } = {}): SVGElement {
  const size = opts.size ?? 18;
  const el = s('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: `ico ${opts.cls ?? ''}`,
    'aria-hidden': opts.label ? undefined : 'true', role: opts.label ? 'img' : undefined, 'aria-label': opts.label,
  });
  appendShapes(el, name);
  return el;
}

/** Appends the icon's shapes into an existing SVG group (used inside the board graph). */
export function appendShapes(parent: SVGElement, name: IconName): void {
  for (const sh of ICONS[name] as readonly Shape[]) {
    if (sh[0] === 'path') parent.append(s('path', { d: sh[1] }));
    else if (sh[0] === 'circle') parent.append(s('circle', { cx: sh[1], cy: sh[2], r: sh[3] }));
    else parent.append(s('rect', { x: sh[1], y: sh[2], width: sh[3], height: sh[4], rx: sh[5] }));
  }
}

export const DOMAIN_ICON: Record<string, IconName> = {
  web: 'globe', routing: 'route', addressing: 'tag', wireless: 'wifi', cloud: 'cloud', cabling: 'cable', any: 'layers',
};
export const KIND_ICON: Record<string, IconName> = {
  fix: 'wrench', combo: 'bolt', check: 'pulse', utility: 'sparkle', resource: 'star', snag: 'warn', counter: 'clock', repair: 'undo',
  gear: 'gear', infrastructure: 'server', rollback: 'x', blindSpot: 'eye',
};
