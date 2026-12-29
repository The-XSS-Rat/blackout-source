// Chat text filter: blocked terms match at word starts, so innocent words that contain a blocked term pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textBlocked } from '../../src/server/accounts.ts';

test('chat text: innocent messages with a blocked term inside a word or across a word gap are allowed', () => {
  for (const t of ['this hit', 'class assignment', 'Scunthorpe', 'hello team', 'good luck all', 'fix the portal', 'a.b.c', 'so it goes', 'Scunthorpe united']) {
    assert.equal(textBlocked(t), false, JSON.stringify(t));
  }
});

test('chat text: real blocked words are still refused, including spelled-out and leet variants', () => {
  for (const t of ['fuck', 'FUCK', 'you fuck', 'fucking', 'shit', 'sh1t', 's.h.1.t', 'f.u.c.k', 'f u c k', 'fu ck', 'f uck', 'what the f uck', 'f​uck', 'f‮u‍c⁠k', 'f_u-c*k', 'nazis', 'hello, whore']) {
    assert.equal(textBlocked(t), true, JSON.stringify(t));
  }
});
