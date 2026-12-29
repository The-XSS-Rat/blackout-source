// M4: the normaliser drops punctuation, spaces and format characters before matching.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callsignValid, textBlocked } from '../../src/server/accounts.ts';

test('chat text: punctuation, spaces and zero-width characters do not hide a blocked word', () => {
  for (const t of ['fuck', 'f.u.c.k', 'f uck', 'f u c k', 'f​uck', 'f‮u‍c⁠k', 'f_u-c*k', 'FUCK', 'fvck'.replace('v', 'u'), 'sh1t', 's.h.1.t', 'what the f uck']) {
    assert.equal(textBlocked(t), true, JSON.stringify(t));
  }
  for (const t of ['good luck all', 'hello team', 'fix the portal', 'a.b.c', '']) assert.equal(textBlocked(t), false, JSON.stringify(t));
});

test('callsign rules still pass', () => {
  for (const ok of ['Kestrel', 'Nimbus_2', 'a-b-c', 'Marlin99']) assert.equal(callsignValid(ok), true, ok);
  for (const bad of ['ab', 'f_u_c_k', 'f-u-c-k', 'Admin1', 'xX_admin_Xx', 'gm', 'sh1t', 'has space', 'zero​width', 'Wesley', 'a'.repeat(17), 5, null]) assert.equal(callsignValid(bad), false, String(bad));
});
