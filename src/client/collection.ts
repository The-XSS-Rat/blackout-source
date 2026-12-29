// Collection, deck builder, packs (with the pack-opening reveal), points ledger and the admin gift form.
import { fill, h } from './dom.ts';
import { api, deckErrText, errMsg, errText } from './api.ts';
import { content } from './content.ts';
import { cardFace, DOMAIN_LABEL } from './cards.ts';
import { heroCard } from './cards.ts';
import { icon } from './icons.ts';
import { errorLine, toast } from './ui.ts';
import { isAdmin, mayGm, refreshBadges, topBar } from './nav.ts';
import type { NavMe, Points } from './nav.ts';
import { fetchDecks } from './deckpick.ts';
import { heroPicker } from './heropick.ts';
import type { DeckRow } from './deckpick.ts';
import { colourOf } from '../rules/types.ts';
import type { CardDef, Content, HeroDef } from '../rules/types.ts';
import { validateDeck, DECK_MAX, DECK_MIN, MAX_COPIES, MAX_RARES, MAX_ULTRAS } from '../rules/decks.ts';

type Side = 'player' | 'gm';
type Nav = (path: string, replace?: boolean) => void;
export interface CollMe extends NavMe { csrf: string }

interface Owned {
  all: boolean;
  cards: Array<{ id: string; side: Side; copies: number }>;
  heroes: Array<{ id: string; side: Side; slot: number }>;
  heroSlots: Record<Side, { owned: number; allowed: number }> | null;
}

const RARITY_LABEL: Record<string, string> = { normal: 'Normal', rare: 'Rare', ultra: 'Ultra' };
const COLOURS = ['web', 'routing', 'addressing', 'wireless', 'cloud', 'cabling'] as const;
const KIND_ORDER = ['fix', 'combo', 'check', 'utility', 'resource', 'snag', 'counter', 'repair', 'gear', 'infrastructure', 'rollback', 'blindSpot'];

const asContent = (): Content => content as unknown as Content;
const sideLabel = (s: Side): string => (s === 'gm' ? 'Game Master' : 'Player');

/** Cards that can be owned: every card of the side except recipe results, which only exist inside a game. */
function poolCards(side: Side): CardDef[] {
  const results = new Set(content.recipes.map((r) => r.result));
  const rank = (c: CardDef): number => { const i = KIND_ORDER.indexOf(c.kind); return i < 0 ? 99 : i; };
  return [...content.cards.values()].filter((c) => c.side === side && !results.has(c.id))
    .sort((a, b) => rank(a) - rank(b) || a.cost - b.cost || a.name.localeCompare(b.name));
}

/** Usable copies per card id (at most 3 each) and the heroes of a side the account may use. */
function usable(o: Owned): { copies: Map<string, number>; heroes: (side: Side) => HeroDef[] } {
  const copies = new Map<string, number>();
  if (o.all) for (const side of ['player', 'gm'] as const) for (const c of poolCards(side)) copies.set(c.id, MAX_COPIES);
  else for (const c of o.cards) copies.set(c.id, Math.min(c.copies, MAX_COPIES));
  const heroes = (side: Side): HeroDef[] => [...content.heroes.values()].filter((x) => x.side === side && (o.all || o.heroes.some((y) => y.id === x.id)));
  return { copies, heroes };
}

const loadOwned = async (): Promise<Owned | null> => { const r = await api<Owned>('GET', '/api/collection'); return r.ok ? r.data : null; };

function seg<T extends string>(label: string, cur: T, opts: Array<[T, string]>, set: (v: T) => void, testid: string): HTMLElement {
  return h('div', { class: 'setting', testid }, h('span', { class: 'setting-label' }, label),
    h('div', { class: 'seg' }, opts.map(([v, t]) => h('button', { type: 'button', class: v === cur ? 'on' : '', testid: `${testid}-${v}`, 'aria-pressed': String(v === cur), onclick: () => { set(v); } }, t))));
}

function screen(me: CollMe, active: 'collection' | 'decks' | 'packs', onSignOut: () => void, testid: string, ...body: Array<HTMLElement | null>): HTMLElement {
  return h('main', { class: 'wrap home', testid }, topBar(me, active, onSignOut), ...body);
}

// ------------------------------------------------------------------ collection

export function collectionScreen(me: CollMe, onSignOut: () => void): HTMLElement {
  const st = { side: 'player' as Side, rarity: 'all', colour: 'all', pickOpen: false };
  const body = h('div', { class: 'coll-body' }, h('p', { class: 'hint' }, 'Loading…'));
  let owned: Owned | null = null;
  const draw = (): void => {
    if (!owned) return;
    const u = usable(owned);
    const cards = poolCards(st.side).filter((c) => u.copies.has(c.id)
      && (st.rarity === 'all' || c.rarity === st.rarity)
      && (st.colour === 'all' || (st.colour === 'none' ? colourOf(c) === null : colourOf(c) === st.colour)));
    const total = [...u.copies.entries()].filter(([id]) => content.cards.get(id)?.side === st.side).reduce((a, [, n]) => a + n, 0);
    const heroes = u.heroes(st.side);
    fill(body,
      h('div', { class: 'filters' },
        mayGm(me.roles) ? seg('Side', st.side, [['player', 'Player'], ['gm', 'Game Master']], (v) => { st.side = v; st.colour = 'all'; draw(); }, 'coll-side') : null,
        seg('Rarity', st.rarity, [['all', 'All'], ['normal', 'Normal'], ['rare', 'Rare'], ['ultra', 'Ultra']], (v) => { st.rarity = v; draw(); }, 'coll-rarity'),
        seg('Colour', st.colour, [['all', 'All'], ...COLOURS.map((c): [string, string] => [c, DOMAIN_LABEL[c] ?? c]), ['none', 'Colourless']], (v) => { st.colour = v; draw(); }, 'coll-colour')),
      owned.all ? h('p', { class: 'panel owns-all', testid: 'owns-all' }, icon('master', { size: 16 }), ' Admin: you own every card and every hero.') : null,
      h('p', { class: 'hint', testid: 'coll-count' }, `${cards.length} different cards shown${owned.all ? '' : ` · ${total} cards in your ${sideLabel(st.side)} collection`}`),
      cards.length === 0 ? h('p', { class: 'empty-state' }, 'No cards match these filters.') : null,
      h('div', { class: 'card-grid', testid: 'coll-grid' }, cards.map((c) => h('div', { class: 'coll-item' },
        cardFace(c, { testid: 'coll-card', badge: h('span', { class: 'copies', testid: 'copies', title: owned!.all ? 'Admins own every card' : 'Copies you own (3 can be used in a deck)' }, owned!.all ? '∞' : `×${owned!.cards.find((x) => x.id === c.id)?.copies ?? 1}`) })))),
      h('h2', null, `${sideLabel(st.side)} heroes`),
      heroes.length === 0 ? h('p', { class: 'hint' }, 'No heroes yet.') : null,
      h('div', { class: 'heroes', testid: 'coll-heroes' }, heroes.map((x) => heroCard(x))),
      owned.heroSlots && owned.heroSlots[st.side].allowed > owned.heroSlots[st.side].owned
        ? h('div', { class: 'panel unlock-slot', testid: 'unlock-slot' },
          h('p', null, icon('gem', { size: 16 }), ' You unlocked a new hero slot.'),
          st.pickOpen
            ? heroPicker(st.side, owned.heroes.map((x) => x.id), () => { st.pickOpen = false; void loadOwned().then((o) => { if (o) { owned = o; draw(); } }); })
            : h('button', { type: 'button', class: 'primary', testid: 'unlock-pick', onclick: () => { st.pickOpen = true; draw(); } }, 'Pick a new hero'))
        : null,
      owned.heroSlots ? h('p', { class: 'hint small' }, `Hero slots used: ${owned.heroSlots[st.side].owned} of ${owned.heroSlots[st.side].allowed} unlocked. More unlock after 3 and 8 finished games.`) : null);
  };
  void loadOwned().then((o) => {
    if (!o) { body.replaceChildren(h('p', { class: 'error' }, errText('internal'))); return; }
    owned = o; draw();
  });
  return screen(me, 'collection', onSignOut, 'collection-screen', h('h1', null, 'Collection'), body);
}

// ------------------------------------------------------------------ decks

export function decksScreen(me: CollMe, onSignOut: () => void): HTMLElement {
  const holder = h('div', { class: 'decks-body' }, h('p', { class: 'hint' }, 'Loading…'));
  const showList = (): void => {
    holder.replaceChildren(h('p', { class: 'hint' }, 'Loading…'));
    void fetchDecks().then((decks) => {
      if (!decks) { holder.replaceChildren(h('p', { class: 'error' }, errText('internal'))); return; }
      holder.replaceChildren(deckList(me, decks, showList, (d, side, ro) => {
        void loadOwned().then((o) => {
          if (!o) { toast(errText('internal'), 'error'); return; }
          holder.replaceChildren(deckEditor(o, d, side, ro, showList));
        });
      }));
    });
  };
  showList();
  return screen(me, 'decks', onSignOut, 'decks-screen', h('h1', null, 'Decks'), holder);
}

function deckList(me: CollMe, decks: DeckRow[], reload: () => void, open: (d: DeckRow | null, side: Side, readonly: boolean) => void): HTMLElement {
  const err = errorLine(null);
  const sides: Side[] = mayGm(me.roles) ? ['player', 'gm'] : ['player'];
  const row = (d: DeckRow): HTMLElement => h('li', { class: `deck-row ${d.valid ? 'legal' : 'draft'}`, testid: 'deck-row', 'data-deck': d.id },
    h('div', { class: 'deck-main' },
      h('b', { testid: 'deck-name' }, d.name),
      h('span', { class: 'gc-meta' },
        h('span', { class: 'pill' }, sideLabel(d.side)),
        h('span', null, content.heroes.get(d.hero)?.name ?? d.hero),
        h('span', null, `${d.cards.length} cards`),
        d.isStarter ? h('span', { class: 'pill starter', testid: 'deck-starter' }, 'Starter · read only') : null,
        h('span', { class: `pill ${d.valid ? 'st-active' : 'st-paused'}`, testid: 'deck-state' }, d.valid ? 'Legal' : 'Draft · not legal')),
      d.valid ? null : h('ul', { class: 'deck-errors', testid: 'deck-errors' }, d.errors.map((e) => h('li', null, deckErrText(e))))),
    h('div', { class: 'admin-actions' },
      d.isStarter
        ? [h('button', { type: 'button', testid: 'deck-view', onclick: () => { open(d, d.side, true); } }, 'View'),
          h('button', { type: 'button', testid: 'deck-copy', onclick: () => { open({ ...d, id: '', name: `${d.name} copy`.slice(0, 40), isStarter: false }, d.side, false); } }, 'Copy')]
        : [h('button', { type: 'button', testid: 'deck-edit', onclick: () => { open(d, d.side, false); } }, 'Edit'),
          h('button', { type: 'button', class: 'danger', testid: 'deck-delete', onclick: () => {
            if (!confirm(`Delete the deck “${d.name}”?`)) return;
            void api('POST', `/api/decks/${d.id}/delete`, {}).then((r) => { if (!r.ok) err.textContent = errMsg(r); else { toast('Deck deleted'); reload(); } });
          } }, 'Delete')]));
  return h('section', null,
    h('div', { class: 'row wrap' }, sides.map((s) => h('button', { type: 'button', class: 'primary', testid: `deck-new-${s}`, onclick: () => { open(null, s, false); } }, icon('plus', { size: 16 }), `New ${sideLabel(s)} deck`))),
    err,
    sides.map((s) => {
      const mine = decks.filter((d) => d.side === s);
      return h('div', { class: 'deck-side' }, h('h2', null, `${sideLabel(s)} decks`),
        mine.length === 0 ? h('p', { class: 'hint' }, 'No decks yet.') : h('ul', { class: 'games', testid: `decks-${s}` }, mine.map(row)));
    }));
}

function deckEditor(o: Owned, deck: DeckRow | null, side: Side, readonly: boolean, back: () => void): HTMLElement {
  const u = usable(o);
  const heroes = u.heroes(side);
  const counts = new Map<string, number>();
  for (const id of deck?.cards ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  const st = { name: deck?.name ?? '', hero: deck?.hero ?? heroes[0]?.id ?? '', rarity: 'all', q: '' };
  const err = errorLine(null);
  const ids = (): string[] => [...counts.entries()].flatMap(([id, n]) => Array.from({ length: n }, () => id));
  const total = (): number => [...counts.values()].reduce((a, n) => a + n, 0);
  const ofRarity = (r: string): number => [...counts.entries()].filter(([id]) => content.cards.get(id)?.rarity === r).reduce((a, [, n]) => a + n, 0);
  const heroColours = (): string[] => (content.heroes.get(st.hero)?.colours ?? []) as string[];
  const fits = (c: CardDef): boolean => { const col = colourOf(c); return col === null || heroColours().includes(col); };

  const countEl = h('span', { class: 'deck-count', testid: 'deck-count' });
  const problems = h('ul', { class: 'deck-errors', testid: 'deck-problems' });
  const listEl = h('ul', { class: 'deck-list', testid: 'deck-cards' });
  const grid = h('div', { class: 'card-grid pool', testid: 'pool-grid' });
  const refs = new Map<string, { item: HTMLElement; num: HTMLElement; add: HTMLButtonElement; rem: HTMLButtonElement }>();

  const canAdd = (c: CardDef): boolean => {
    const n = counts.get(c.id) ?? 0;
    if (n >= (u.copies.get(c.id) ?? 0) || n >= MAX_COPIES || total() >= DECK_MAX) return false;
    if (c.rarity === 'rare' && ofRarity('rare') >= MAX_RARES) return false;
    if (c.rarity === 'ultra' && ofRarity('ultra') >= MAX_ULTRAS) return false;
    return true;
  };
  const change = (c: CardDef, d: 1 | -1): void => {
    const n = counts.get(c.id) ?? 0;
    if (d === 1 && !canAdd(c)) return;
    if (d === -1 && n === 0) return;
    if (n + d <= 0) counts.delete(c.id); else counts.set(c.id, n + d);
    refresh();
  };

  const refresh = (): void => {
    const t = total();
    const errs = validateDeck(st.hero, ids(), side, asContent());
    countEl.textContent = `${t} / ${DECK_MIN}–${DECK_MAX} cards`;
    countEl.className = `deck-count ${t >= DECK_MIN && t <= DECK_MAX ? 'ok' : 'bad'}`;
    problems.replaceChildren(...(errs.length === 0 ? [h('li', { class: 'ok', testid: 'deck-legal' }, icon('check', { size: 14 }), ' This deck is legal.')] : errs.map((e) => h('li', null, deckErrText(e)))));
    for (const [id, r] of refs) {
      const c = content.cards.get(id)!;
      const n = counts.get(id) ?? 0;
      r.num.textContent = `${n}/${Math.min(u.copies.get(id) ?? 0, MAX_COPIES)}`;
      r.add.disabled = !canAdd(c); r.rem.disabled = n === 0;
      r.item.classList.toggle('in-deck', n > 0);
    }
    listEl.replaceChildren(...[...counts.entries()].map(([id, n]) => h('li', { testid: 'deck-card', 'data-card': id },
      h('span', { class: `list-name c-${colourOf(content.cards.get(id)!) ?? 'none'}` }, content.cards.get(id)!.name), h('b', null, `×${n}`),
      readonly ? null : h('button', { type: 'button', class: 'mini', 'aria-label': `Remove one ${content.cards.get(id)!.name}`, testid: 'deck-card-remove', onclick: () => { change(content.cards.get(id)!, -1); } }, icon('minus', { size: 12 })))));
  };

  const buildPool = (): void => {
    refs.clear();
    const q = st.q.trim().toLowerCase();
    const list = poolCards(side).filter((c) => u.copies.has(c.id) && fits(c) && (st.rarity === 'all' || c.rarity === st.rarity) && (!q || c.name.toLowerCase().includes(q)));
    grid.replaceChildren(...list.map((c) => {
      const num = h('span', { class: 'pool-num', testid: 'pool-num' });
      const add = h('button', { type: 'button', testid: 'pool-add', 'aria-label': `Add ${c.name}`, onclick: () => { change(c, 1); } }, icon('plus', { size: 14 }));
      const rem = h('button', { type: 'button', testid: 'pool-remove', 'aria-label': `Remove ${c.name}`, onclick: () => { change(c, -1); } }, icon('minus', { size: 14 }));
      const item = h('div', { class: 'pool-item', testid: 'pool-item', 'data-card': c.id }, cardFace(c, { small: true, testid: 'pool-card' }),
        h('div', { class: 'pool-ctl' }, rem, num, add));
      refs.set(c.id, { item, num, add, rem });
      return item;
    }));
    refresh();
  };

  const changeHero = (hero: string): void => {
    st.hero = hero;
    const gone = [...counts.keys()].filter((id) => !fits(content.cards.get(id)!));
    for (const id of gone) counts.delete(id);
    if (gone.length > 0) toast(`${gone.length} card${gone.length === 1 ? '' : 's'} outside the new hero’s colours removed`);
    buildPool();
  };

  const save = async (): Promise<void> => {
    err.textContent = '';
    const name = st.name.trim();
    if (!/^[\p{L}\p{N} _.'-]{1,40}$/u.test(name)) { err.textContent = 'Give the deck a name: letters, digits, spaces, up to 40.'; return; }
    const legal = validateDeck(st.hero, ids(), side, asContent()).length === 0;
    const r = deck && deck.id
      ? await api<DeckRow>('POST', `/api/decks/${deck.id}`, { name, hero: st.hero, cards: ids() })
      : await api<DeckRow>('POST', '/api/decks', { side, hero: st.hero, name, cards: ids() });
    if (!r.ok) { err.textContent = errMsg(r); return; }
    toast(r.data.valid || legal ? 'Deck saved' : 'Saved as a draft: it is not legal yet');
    back();
  };

  const title = readonly ? `Starter deck: ${deck!.name}` : deck && deck.id ? 'Edit deck' : `New ${sideLabel(side)} deck`;
  if (readonly) {
    refresh();
    return h('section', { class: 'deck-editor', testid: 'deck-editor' }, h('h2', null, title),
      h('p', { class: 'hint' }, `Hero: ${content.heroes.get(st.hero)?.name ?? st.hero}. Starter decks cannot be changed: copy it to build your own.`),
      countEl, h('div', { class: 'card-grid' }, [...counts.entries()].map(([id, n]) => h('div', { class: 'coll-item' }, cardFace(content.cards.get(id), { testid: 'deck-view-card', badge: h('span', { class: 'copies' }, `×${n}`) })))),
      h('div', { class: 'row' }, h('button', { type: 'button', testid: 'deck-back', onclick: back }, icon('arrowLeft', { size: 14 }), 'Back')));
  }

  const nameIn = h('input', { type: 'text', id: 'deck-name', testid: 'deck-name-input', maxlength: 40, value: st.name, placeholder: 'e.g. Edge crew', autocomplete: 'off' });
  nameIn.addEventListener('input', () => { st.name = nameIn.value; });
  const heroSel = h('select', { id: 'deck-hero', testid: 'deck-hero', 'aria-label': 'Hero' }, heroes.map((x) => h('option', { value: x.id, selected: x.id === st.hero }, `${x.name} (${x.colours.map((c) => DOMAIN_LABEL[c]).join(' + ')})`)));
  heroSel.addEventListener('change', () => { changeHero(heroSel.value); });
  const searchIn = h('input', { type: 'search', testid: 'pool-search', 'aria-label': 'Search cards', placeholder: 'Search cards', autocomplete: 'off' });
  searchIn.addEventListener('input', () => { st.q = searchIn.value; buildPool(); });
  const fromStarter = h('button', { type: 'button', testid: 'deck-from-starter', onclick: () => {
    const start = content.starters[side][st.hero] ?? [];
    counts.clear();
    for (const id of start) counts.set(id, Math.min((counts.get(id) ?? 0) + 1, u.copies.get(id) ?? 0));
    for (const [id, n] of [...counts]) if (n <= 0) counts.delete(id);
    refresh();
  } }, 'Fill with the starter deck');
  const rarSeg = h('div', { class: 'seg', testid: 'pool-rarity' }, [['all', 'All'], ['normal', 'Normal'], ['rare', 'Rare'], ['ultra', 'Ultra']].map(([v, t]) => h('button', {
    type: 'button', class: v === st.rarity ? 'on' : '', testid: `pool-rarity-${v}`, onclick: (e: Event) => {
      st.rarity = v!; rarSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget)); buildPool();
    },
  }, t)));
  buildPool();

  return h('section', { class: 'deck-editor', testid: 'deck-editor' },
    h('h2', null, title),
    h('div', { class: 'deck-top' },
      h('label', { class: 'grow' }, 'Deck name', nameIn),
      h('label', { class: 'grow' }, 'Hero', heroSel)),
    h('div', { class: 'deck-cols' },
      h('div', { class: 'deck-pool' },
        h('div', { class: 'row wrap' }, rarSeg, searchIn),
        h('p', { class: 'hint small' }, `Cards you own that fit ${content.heroes.get(st.hero)?.name ?? 'the hero'}’s colours, plus colourless cards. Up to ${MAX_COPIES} copies, ${MAX_RARES} rares and ${MAX_ULTRAS} ultra per deck.`),
        grid),
      h('aside', { class: 'panel deck-side-panel' },
        countEl, problems, fromStarter,
        h('h3', null, 'In this deck'), listEl, err,
        h('div', { class: 'row wrap' },
          h('button', { type: 'button', class: 'primary', testid: 'deck-save', onclick: () => { void save(); } }, 'Save deck'),
          h('button', { type: 'button', testid: 'deck-cancel', onclick: back }, 'Cancel')))));
}

// ------------------------------------------------------------------ packs

interface PackRow { id: string; side: Side; kind: string; state: string; createdAt: string; openedAt: string | null; cards: Array<{ id: string; rarity: string }> | null }
const KIND_LABEL: Record<string, string> = { single: 'Booster pack', welcome5: 'Welcome pack', rare: 'Rare pack', ultra: 'Ultra pack' };
const REASON: Record<string, string> = { turn: 'Turn played', quiz: 'Quiz answered right', finish: 'Game finished', win: 'Game won', spend_pack: 'Bought a pack', admin_grant: 'Gift from an admin' };
const fmtDate = (iso: string): string => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const reduceMotion = (): boolean => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The reveal: cards lie face down and flip one by one (a CSS animation; with reduced motion they are simply shown). Rare and ultra glow and say so in words. */
function revealOverlay(pack: PackRow, done: () => void): HTMLElement {
  const cards = pack.cards ?? [];
  const status = h('p', { class: 'hint', testid: 'reveal-status', 'aria-live': 'polite' }, '');
  let shown = 0;
  const mark = (el: HTMLElement): void => {
    if (el.classList.contains('revealed')) return;
    el.classList.add('revealed'); shown++;
    status.textContent = shown === cards.length ? `All ${cards.length} cards revealed.` : `${shown} of ${cards.length} revealed`;
  };
  const items = cards.map((c, i) => {
    const def = content.cards.get(c.id);
    const front = h('div', { class: 'rc-front' }, cardFace(def, { testid: 'reveal-face' }),
      c.rarity === 'normal' ? null : h('span', { class: `rar-tag ${c.rarity}`, testid: 'rarity-tag' }, icon('sparkle', { size: 12 }), RARITY_LABEL[c.rarity] ?? c.rarity));
    const el = h('div', { class: `reveal-card rar-${c.rarity}`, testid: 'reveal-card', 'data-card': c.id, 'data-rarity': c.rarity, style: `--i:${i}` },
      h('div', { class: 'rc-back', 'aria-hidden': 'true' }, icon('power', { size: 34 })), front);
    front.addEventListener('animationend', (e) => { if (e.target === front) mark(el); });
    return el;
  });
  const wrap = h('div', { class: 'reveal-row', testid: 'reveal-row' }, items);
  const skip = h('button', { type: 'button', testid: 'reveal-skip', onclick: () => { wrap.classList.add('skip'); items.forEach(mark); } }, 'Reveal all');
  const close = h('button', { type: 'button', class: 'primary', testid: 'reveal-done', onclick: done }, 'Done');
  if (reduceMotion()) { wrap.classList.add('skip'); queueMicrotask(() => { items.forEach(mark); }); }
  return h('div', { class: 'modal-back', testid: 'pack-reveal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Pack opened' },
    h('div', { class: 'modal reveal' }, h('h2', null, `${KIND_LABEL[pack.kind] ?? 'Pack'} · ${sideLabel(pack.side)}`), wrap, status,
      h('div', { class: 'row' }, skip, close)));
}

export function packsScreen(me: CollMe, onSignOut: () => void): HTMLElement {
  const body = h('div', { class: 'packs-body' }, h('p', { class: 'hint' }, 'Loading…'));
  const err = errorLine(null);
  const overlay = h('div', { testid: 'reveal-slot' });
  let packs: PackRow[] = [];
  let pts: Points | null = null;

  const load = async (): Promise<void> => {
    const [p, q] = await Promise.all([api<{ packs: PackRow[] }>('GET', '/api/packs'), api<Points>('GET', '/api/points')]);
    if (!p.ok || !q.ok) { body.replaceChildren(h('p', { class: 'error' }, errText(p.ok ? (q as { error: string }).error : p.error))); return; }
    packs = p.data.packs; pts = q.data; draw();
  };

  const open = async (p: PackRow): Promise<void> => {
    err.textContent = '';
    const r = await api<PackRow & { alreadyOpened: boolean }>('POST', `/api/packs/${p.id}/open`, {});
    if (!r.ok) { err.textContent = errText(r.error); return; }
    overlay.replaceChildren(revealOverlay(r.data, () => { overlay.replaceChildren(); void load(); }));
  };

  const buy = async (side: Side): Promise<void> => {
    err.textContent = '';
    const r = await api<{ packId: string; balance: number }>('POST', '/api/packs/buy-with-points', { side });
    if (!r.ok) { err.textContent = errText(r.error); return; }
    toast('Pack bought. It is waiting below.');
    refreshBadges();
    await load();
  };

  const draw = (): void => {
    if (!pts) return;
    const price = pts.packPrice;
    const sides: Side[] = mayGm(me.roles) ? ['player', 'gm'] : ['player'];
    const unopened = packs.filter((p) => p.state === 'unopened');
    const opened = packs.filter((p) => p.state === 'opened');
    fill(body,
      h('section', { class: 'panel points-panel', testid: 'points-panel' },
        h('h3', null, icon('star', { size: 16 }), ' Points'),
        h('div', { class: 'buy-row' }, sides.map((s) => {
          const bal = s === 'gm' ? pts!.gm : pts!.player;
          const can = bal >= price;
          return h('div', { class: 'buy-card' },
            h('div', null, h('b', { testid: `balance-${s}` }, `${bal.toLocaleString('en-GB')} points`), h('span', { class: 'dim' }, ` · ${sideLabel(s)}`)),
            h('button', { type: 'button', class: can ? 'primary' : '', testid: `buy-${s}`, disabled: !can, onclick: () => { void buy(s); } },
              `Buy single pack — ${price.toLocaleString('en-GB')} points`),
            can ? null : h('span', { class: 'hint small' }, `${(price - bal).toLocaleString('en-GB')} more points needed.`));
        })),
        err),
      h('section', null, h('h2', null, 'Unopened packs'),
        unopened.length === 0 ? h('p', { class: 'hint', testid: 'no-packs' }, 'No packs waiting. Play games to earn points, then buy one.') : null,
        h('ul', { class: 'games', testid: 'packs-unopened' }, unopened.map((p) => h('li', { class: 'game-card pack-row', testid: 'pack-row' },
          h('div', { class: 'game-link' }, h('span', { class: 'role-ic' }, icon('gem', { size: 22 })),
            h('span', { class: 'gc-main' }, h('b', null, KIND_LABEL[p.kind] ?? p.kind), h('span', { class: 'gc-meta' }, h('span', { class: 'pill' }, sideLabel(p.side)), h('span', { class: 'dim' }, fmtDate(p.createdAt)))),
            h('button', { type: 'button', class: 'primary', testid: 'pack-open', onclick: () => { void open(p); } }, 'Open')))))),
      h('section', null, h('h2', null, 'Opened packs'),
        opened.length === 0 ? h('p', { class: 'hint' }, 'Nothing opened yet.') : null,
        h('ul', { class: 'games', testid: 'packs-opened' }, opened.slice(0, 30).map(openedRow))),
      h('section', null, h('h2', null, 'Points history'),
        pts.recent.length === 0 ? h('p', { class: 'hint' }, 'No points yet. A played turn earns 10, a right quiz answer 5 more.') : null,
        h('ul', { class: 'ledger', testid: 'ledger' }, pts.recent.map((l) => h('li', { testid: 'ledger-row' },
          h('span', { class: `delta ${l.delta < 0 ? 'neg' : 'pos'}`, testid: 'ledger-delta' }, `${l.delta > 0 ? '+' : '−'}${Math.abs(l.delta).toLocaleString('en-GB')}`),
          h('span', { class: 'grow', testid: 'ledger-reason' }, REASON[l.reason] ?? l.reason), h('span', { class: 'pill' }, sideLabel(l.pool)), h('span', { class: 'dim small' }, fmtDate(l.at)))))),
      isAdmin(me.roles) ? giftForm(() => { refreshBadges(); void load(); }) : null);
  };

  void load();
  return screen(me, 'packs', onSignOut, 'packs-screen', h('h1', null, 'Packs'), body, overlay);
}

function openedRow(p: PackRow): HTMLElement {
  const cardsEl = h('div', { class: 'opened-cards' });
  const d = h('details', { class: 'game-card opened-pack', testid: 'opened-pack' },
    h('summary', null, icon('gem', { size: 15 }), ` ${KIND_LABEL[p.kind] ?? p.kind} · ${sideLabel(p.side)} · ${p.openedAt ? fmtDate(p.openedAt) : ''}`), cardsEl);
  d.addEventListener('toggle', () => {
    if (!d.open || cardsEl.childElementCount > 0) return;
    void api<PackRow>('GET', `/api/packs/${p.id}`).then((r) => {
      if (!r.ok || !r.data.cards) { cardsEl.replaceChildren(h('p', { class: 'error' }, errText(r.ok ? 'internal' : r.error))); return; }
      cardsEl.replaceChildren(...r.data.cards.map((c) => h('div', { class: `coll-item rar-${c.rarity}` }, cardFace(content.cards.get(c.id), { small: true, testid: 'opened-card' }),
        c.rarity === 'normal' ? null : h('span', { class: `rar-tag ${c.rarity}` }, RARITY_LABEL[c.rarity] ?? c.rarity))));
    });
  });
  return h('li', null, d);
}

const newKey = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Admins: gift packs or points to a callsign or to the humans of a game. The key makes a retried click a no-op. */
function giftForm(done: () => void): HTMLElement {
  const st = { target: 'callsign' as 'callsign' | 'gameId', kind: 'packs' as 'packs' | 'points', side: 'player' as Side, key: newKey() };
  const err = errorLine(null);
  const root = h('section', { class: 'panel gift', testid: 'gift-form' });
  const draw = (): void => {
    const who = h('input', { type: 'text', id: 'gift-target', testid: 'gift-target', autocomplete: 'off', placeholder: st.target === 'callsign' ? 'Callsign' : 'Game id', 'aria-label': st.target === 'callsign' ? 'Callsign' : 'Game id' });
    const amount = h('input', { type: 'number', id: 'gift-amount', testid: 'gift-amount', min: 1, max: st.kind === 'packs' ? 20 : 100000, value: st.kind === 'packs' ? 1 : 1000, 'aria-label': st.kind === 'packs' ? 'Number of packs' : 'Points' });
    const note = h('input', { type: 'text', id: 'gift-note', testid: 'gift-note', maxlength: 200, autocomplete: 'off', placeholder: 'Why (required, logged)', 'aria-label': 'Note' });
    const send = async (): Promise<void> => {
      err.textContent = '';
      const body: Record<string, unknown> = { kind: st.kind, side: st.side, note: note.value.trim(), key: st.key, [st.target]: who.value.trim() };
      body[st.kind === 'packs' ? 'qty' : 'amount'] = Number(amount.value);
      const r = await api<{ giftId: string; recipients: unknown; replayed: boolean }>('POST', '/api/admin/gifts', body);
      if (!r.ok) { err.textContent = errText(r.error); return; }
      const n = Array.isArray(r.data.recipients) ? r.data.recipients.length : Number(r.data.recipients) || 1;
      toast(r.data.replayed ? 'That gift was already sent' : `Gift sent to ${n} ${n === 1 ? 'account' : 'accounts'}`);
      st.key = newKey();
      note.value = '';
      done();
    };
    root.replaceChildren(h('h3', null, icon('gem', { size: 16 }), ' Gift (admin)'),
      h('div', { class: 'settings-grid' },
        seg('To', st.target, [['callsign', 'A callsign'], ['gameId', 'A game']], (v) => { st.target = v; draw(); }, 'gift-to'),
        seg('Gift', st.kind, [['packs', 'Packs'], ['points', 'Points']], (v) => { st.kind = v; draw(); }, 'gift-kind'),
        seg('Side', st.side, [['player', 'Player'], ['gm', 'Game Master']], (v) => { st.side = v; draw(); }, 'gift-side'),
        h('label', null, st.target === 'callsign' ? 'Callsign' : 'Game id', who),
        h('label', null, st.kind === 'packs' ? 'Packs (1–20)' : 'Points (1–100,000)', amount),
        h('label', null, 'Note', note)),
      err, h('button', { type: 'button', class: 'primary', testid: 'gift-send', onclick: () => { void send(); } }, 'Send gift'));
  };
  draw();
  return root;
}
