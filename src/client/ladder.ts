// Where Blackout sits in The XSS Rat ecosystem: the link back to the hub, the rung with the step after it, and which login works here.
// Site names and addresses live in this file only, so a change to the agreed list is made once.
import { h } from './dom.ts';
import { icon } from './icons.ts';

const HUB = { name: 'Rat Pack', url: 'https://me.thexssrat.com' };
const LABS = { name: 'Labs', url: 'https://labs.thexssrat.com' };

/** For every header. A plain link: no session, script or progress crosses between the sites through the browser. */
export function hubLink(): HTMLElement {
  return h('a', { class: 'hub-link', href: HUB.url, testid: 'hub-link' }, icon('arrowLeft', { size: 15 }), HUB.name);
}

/** Which account signs you in, in one sentence. */
export function loginHelp(): HTMLElement {
  return h('p', { class: 'hint', testid: 'login-help' }, `Sign in with your XSS Rat account, the same one you use for ${HUB.name} and ${LABS.name} (not your Podia login).`);
}

/** The rung, and what to do after it. */
export function ladderNote(): HTMLElement {
  return h('p', { class: 'ladder-note', testid: 'ladder-note' },
    h('b', null, 'Step 2 of 4: Practise.'), ' Blackout is the optional game on this step. ',
    h('b', null, 'Next:'), ' take on a lab on ', h('a', { href: LABS.url }, LABS.name), ', then find your next step on ', h('a', { href: HUB.url }, HUB.name), '.');
}
