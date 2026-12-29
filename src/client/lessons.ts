// Admins: what the player brain learned from people (the mistakes they fixed), and a rebuild now. See src/server/lessons.ts.
import { h } from './dom.ts';
import { api, errText } from './api.ts';
import { icon } from './icons.ts';

interface LessonRow {
  pattern: string; advice: string; mistake: string; measure: string; madeMistake: number; improvers: number;
  samplesBefore: number; samplesAfter: number; before: number; after: number; validated: boolean;
}
interface Lessons { games: number; updatedAt: string | null; lessons: LessonRow[] }

const show = (l: LessonRow, v: number): string => (l.measure.endsWith('rate') ? `${Math.round(v * 100)}%` : v.toFixed(1));

export function lessonsPanel(): HTMLElement {
  const root = h('section', { class: 'panel lessons-panel', testid: 'lessons-panel' });
  const draw = (d: Lessons | null, note?: string): void => {
    const rows = (d?.lessons ?? []).map((l) => h('li', { class: l.validated ? 'ok' : 'dim', testid: 'lesson' },
      l.validated ? icon('check', { size: 13 }) : icon('clock', { size: 13 }), ' ',
      h('b', null, l.advice), ' ',
      h('span', { class: 'small' }, l.improvers > 0
        ? `${l.improvers} of ${l.madeMistake} people stopped ${l.mistake}: ${l.measure} ${show(l, l.before)} → ${show(l, l.after)}${l.validated ? '' : ' (gathering data)'}`
        : `gathering data (${l.madeMistake} people made this mistake, none switched yet)`)));
    root.replaceChildren(
      h('h3', null, icon('bot', { size: 16 }), ' Player brain: lessons from people'),
      h('p', { class: 'hint small' }, 'Claude bot players learn from the mistakes people fixed, not from their best plays. Ticked lessons are in Claude\'s prompt. Rebuilt from ended games every few hours; no names are kept.'),
      d === null ? h('p', { class: 'hint small' }, 'Loading…')
        : h('p', { class: 'hint small', testid: 'lessons-meta' }, d.updatedAt ? `${d.games} games read, ${new Date(d.updatedAt).toLocaleString()}.` : 'Not built yet.'),
      h('ul', { class: 'lessons' }, ...rows),
      h('div', null, h('button', { testid: 'lessons-rebuild', onclick: () => {
        draw(d, 'Rebuilding…');
        void api<Lessons>('POST', '/api/admin/lessons/rebuild', {}).then((r) => draw(r.ok ? r.data : d, r.ok ? 'Rebuilt.' : errText(r.error)));
      } }, 'Rebuild now')),
      ...(note ? [h('p', { class: 'small', testid: 'lessons-note' }, note)] : []));
  };
  draw(null);
  void api<Lessons>('GET', '/api/admin/lessons').then((r) => draw(r.ok ? r.data : { games: 0, updatedAt: null, lessons: [] }, r.ok ? undefined : errText(r.error)));
  return root;
}
