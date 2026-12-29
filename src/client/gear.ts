// Gear (players) and root causes (Game Master; the engine's 'infrastructure') on the client: which cards go into a slot, the action to send,
// and the words shown for them. Pure helpers with no DOM, so they are unit tested.
import { GEAR_SLOTS } from '../rules/actions.ts';
import type { CardDef } from '../rules/types.ts';
import type { CardInstance } from '../rules/state.ts';

export { GEAR_SLOTS };
export type SlotKind = 'equip' | 'install';

/** 'equip' for a player's gear card, 'install' for the Game Master's infrastructure card, else null. */
export function slotKind(d: CardDef | undefined): SlotKind | null {
  if (!d) return null;
  if (d.side === 'player' && d.kind === 'gear') return 'equip';
  if (d.side === 'gm' && d.kind === 'infrastructure') return 'install';
  return null;
}

export const SLOT_VERB: Record<SlotKind, string> = { equip: 'Equip', install: 'Add' };

/** True when every slot is taken, so the player must pick a card to replace. */
export const slotsFull = (used: readonly CardInstance[] | undefined): boolean => (used?.length ?? 0) >= GEAR_SLOTS;

/** The action to post for a gear or infrastructure card; `replace` is the iid of the equipped card to swap out. */
export function slotAction(kind: SlotKind, iid: string, replace?: string): Record<string, unknown> {
  const t = kind === 'equip' ? 'equip' : 'gmInstall';
  return replace === undefined ? { t, iid } : { t, iid, replace };
}

/** The toast for the gear events: who did it and what. */
export function slotNews(type: string, who: string, card: string): string | null {
  if (type === 'gearEquipped') return `${who} equipped ${card}`;
  if (type === 'infraInstalled') return `The Game Master added a root cause: ${card}`;
  return null;
}
