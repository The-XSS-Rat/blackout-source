// Small shared UI bits: toasts, the invite form, error lines.
import { h } from './dom.ts';
import { api, errText } from './api.ts';

export function toast(text: string, kind: 'info' | 'error' = 'info'): void {
  let box = document.getElementById('toasts');
  if (!box) { box = h('div', { id: 'toasts', 'aria-live': 'polite' }); document.body.append(box); }
  const t = h('div', { class: `toast ${kind}`, testid: 'toast', role: kind === 'error' ? 'alert' : 'status' }, text);
  if (kind === 'info') box.querySelectorAll('.toast:not(.error)').forEach((o) => o.remove()); // only the latest news stays up
  box.append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 5000 : 3000);
}

export function errorLine(text: string | null): HTMLElement {
  return h('p', { class: 'error', role: 'alert', testid: 'error' }, text ?? '');
}

/** "Invite link": uses, days, note. The link is shown once, with a copy button. */
export function inviteForm(gameId: string): HTMLElement {
  const root = h('div', { class: 'panel invite', testid: 'invite-form' });
  const uses = h('input', { type: 'number', min: 1, max: 20, value: 5, id: `uses-${gameId}`, testid: 'invite-uses' });
  const days = h('input', { type: 'number', min: 1, max: 30, value: 7, id: `days-${gameId}`, testid: 'invite-days' });
  const note = h('input', { type: 'text', maxlength: 200, placeholder: 'Note (only you see it)', id: `note-${gameId}`, testid: 'invite-note' });
  const out = h('div', { class: 'invite-out' });
  const err = errorLine(null);
  const go = async (): Promise<void> => {
    err.textContent = '';
    const body: Record<string, unknown> = { uses: Number(uses.value), expiresDays: Number(days.value) };
    if (note.value.trim()) body.note = note.value.trim();
    const r = await api<{ url: string }>('POST', `/api/games/${gameId}/invites`, body);
    if (!r.ok) { err.textContent = errText(r.error); return; }
    const url = r.data.url;
    const field = h('input', { type: 'text', readonly: true, value: url, class: 'url', testid: 'invite-url', 'aria-label': 'Invite link' });
    const copy = h('button', { type: 'button', testid: 'invite-copy', onclick: () => {
      void navigator.clipboard?.writeText(url).then(() => toast('Link copied'), () => { field.select(); toast('Press Ctrl+C to copy'); });
    } }, 'Copy');
    out.replaceChildren(h('p', { class: 'hint' }, 'This link is shown once. Copy it now.'), h('div', { class: 'row' }, field, copy));
  };
  root.append(
    h('h3', null, 'Invite link'),
    h('div', { class: 'row wrap' },
      h('label', null, 'Uses ', uses), h('label', null, 'Valid for (days) ', days), h('label', { class: 'grow' }, 'Note ', note),
      h('button', { type: 'button', class: 'primary', testid: 'invite-create', onclick: () => { void go(); } }, 'Create invite link')),
    err, out);
  return root;
}
