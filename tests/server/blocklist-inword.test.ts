// Chat filter: compounds are caught by the in-word list; innocent words stay allowed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textBlocked } from '../../src/server/accounts.ts';

test('chat text: compounds are blocked by the in-word list', () => {
  for (const t of ['motherfucker', 'bullshit', 'what a dumbass', 'MOTHERFUCKER!', 'holy sh1t', 'unfuckingbelievable', 'asshole', 'bitchy']) {
    assert.equal(textBlocked(t), true, t);
  }
});

test('chat text: innocent words still pass', () => {
  for (const t of ['this hit', 'class assignment', 'Scunthorpe', 'assess the risk', 'classic', 'Atwater', 'Cockpit check', 'snigger', 'Skyscraper', 'shiitake mushrooms']) {
    assert.equal(textBlocked(t), false, t);
  }
});

test('extended block list: new word-start terms are blocked, their innocent neighbours are not', () => {
  for (const t of ['you bastard', 'pornhub', 'killyourself', 'wanker']) assert.equal(textBlocked(t), true, t);
  for (const t of ['rapeseed oil', 'retardant', 'wankel engine', 'dickens', 'raccoon', 'spice', 'bikes']) assert.equal(textBlocked(t), false, t);
});
