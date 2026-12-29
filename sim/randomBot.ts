// Random baseline bots for the bot-strength check. They look only at their own view, build every
// action their hand and the board allow, and take one uniformly among those the rules accept
// (`legal` is the rules engine's own yes/no on a copy of the state). A bot ends its turn at random
// (15 % per step) or when nothing is legal; if ending is refused because the hand is over the limit
// it releases the extra cards first.
import type { Action } from '../src/rules/actions.ts';
import type { Dice } from '../src/rules/dice.ts';
import type { GameState } from '../src/rules/state.ts';
import { viewFor } from '../src/rules/views.ts';
import type { Content } from '../src/rules/types.ts';

const END_CHANCE = 15;

// First legal action of a uniform shuffle = a uniform draw among the legal ones.
function firstLegal(cands: Action[], dice: Dice, legal: (a: Action) => boolean): Action | null {
  const a = [...cands];
  for (let i = a.length - 1; i > 0; i--) {
    const j = dice.int(0, i);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a.find(legal) ?? null;
}

function endTurn(end: Action, hand: string[], limit: number, dice: Dice, legal: (a: Action) => boolean, release: (iids: string[]) => Action): Action {
  if (legal(end)) return end;
  const over = Math.max(1, hand.length - limit);
  const cards = [...hand];
  const out: string[] = [];
  for (let i = 0; i < over && cards.length > 0; i++) out.push(cards.splice(dice.int(0, cards.length - 1), 1)[0]!);
  return release(out);
}

export function randomPlayerAction(s: GameState, seat: number, content: Content, dice: Dice, legal: (a: Action) => boolean): Action {
  const v = viewFor(s, { kind: 'player', seat });
  if (!v.me?.began) return { t: 'beginTurn', quizCorrect: dice.int(1, 100) <= 50 };
  const me = v.seats.find((x) => x.seat === seat)!;
  const hand = me.hand ?? [];
  const assets = v.assets.filter((a) => !a.restored).map((a) => a.id);
  if (dice.int(1, 100) > END_CHANCE) {
    const cands: Action[] = [];
    const ownQ = v.queue.filter((q) => q.seat === seat).map((q) => q.qid);
    for (const c of hand) {
      const d = content.cards.get(c.defId)!;
      if (d.kind === 'fix' || d.kind === 'combo') for (const t of assets) cands.push({ t: 'queueFix', iid: c.iid, target: t });
      else if (d.kind === 'check') for (const t of assets) cands.push({ t: 'check', iid: c.iid, target: t });
      else if (d.kind === 'resource') cands.push({ t: 'resource', iid: c.iid });
      else if (d.kind === 'gear') cands.push({ t: 'equip', iid: c.iid });
    }
    const e = content.heroes.get(me.hero ?? '')?.active.instant.e as string | undefined;
    if (e === 'boost') { for (const q of ownQ) cands.push({ t: 'heroActive', qid: q }); }
    else if (e === 'giveStars') { for (const x of v.seats) if (x.seat !== seat) cands.push({ t: 'heroActive', seat: x.seat }); }
    else if (e === 'scry' && v.me.scry) cands.push({ t: 'heroActive', order: v.me.scry.map((c) => c.iid) });
    else cands.push({ t: 'heroActive' });
    const a = firstLegal(cands, dice, legal);
    if (a) return a;
  }
  return endTurn({ t: 'endTurn' }, hand.map((c) => c.iid), content.balance.handLimit, dice, legal, (iids) => ({ t: 'release', iids }));
}

export function randomGmAction(s: GameState, content: Content, dice: Dice, legal: (a: Action) => boolean): Action {
  const v = viewFor(s, { kind: 'gm' });
  const hand = v.gmHand ?? [];
  const assets = v.assets.map((a) => a.id);
  if (dice.int(1, 100) > END_CHANCE) {
    const cands: Action[] = [];
    const qids = v.queue.map((q) => q.qid);
    for (const c of hand) {
      const d = content.cards.get(c.defId)!;
      if (d.kind === 'snag') for (const t of assets) cands.push({ t: 'gmSnag', iid: c.iid, target: t });
      else if (d.kind === 'repair') for (const t of assets) cands.push({ t: 'gmRepair', iid: c.iid, target: t });
      else if (d.kind === 'counter') for (const q of qids) cands.push({ t: 'gmCounter', iid: c.iid, qid: q });
      else if (d.kind === 'rollback') for (const q of qids) cands.push({ t: 'gmRollback', iid: c.iid, qid: q });
      else if (d.kind === 'blindSpot') for (const t of assets) cands.push({ t: 'gmBlindSpot', iid: c.iid, target: t });
      else if (d.kind === 'resource') cands.push({ t: 'gmResource', iid: c.iid });
      else if (d.kind === 'infrastructure') cands.push({ t: 'gmInstall', iid: c.iid });
    }
    const active: string | undefined = content.heroes.get(v.gm.hero)?.active.instant.e;
    if (active === 'fortify') { for (const t of assets) cands.push({ t: 'gmHeroActive', asset: t }); }
    else cands.push({ t: 'gmHeroActive' });
    const a = firstLegal(cands, dice, legal);
    if (a) return a;
  }
  return endTurn({ t: 'gmEndTurn' }, hand.map((c) => c.iid), content.balance.gmHandLimit, dice, legal, (iids) => ({ t: 'gmRelease', iids }));
}

