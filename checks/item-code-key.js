// checks/item-code-key.js
//
// ONE QUESTION, ONE KEY, BY THE FORM'S OWN ITEM CODE (Megan, 2026-12-03:
// "Match names by the form's real item code, not a list of names from past
// deals"). Two review reads naming one question differently must count as the
// same question; different questions must never merge.
//   node checks/item-code-key.js
const assert = require('assert');
process.env.ANTHROPIC_API_KEY = '';
const log = console.log; console.log = () => {}; console.warn = () => {};
const I = require('../netlify/functions/disclosure-intake-check-background')._internal;
console.log = log;
let n = 0;
const same = (a, b) => { assert.strictEqual(I.itemCode(...a), I.itemCode(...b), `${a.join(' ')} = ${b.join(' ')}`); n++; };
const differ = (a, b) => { assert.notStrictEqual(I.itemCode(...a), I.itemCode(...b), `${a.join(' ')} != ${b.join(' ')}`); n++; };

// The same item, written two ways.
same(['FHDS', 'Section 2'], ['FHDS', '2']);
same(['FHDS', 'FHDS 2'], ['FHDS', '2']);
same(['FHDS', '2C (4)'], ['FHDS', '2C(4)']);
same(['TDS', 'II A, 220 Volt Wiring'], ['TDS', 'II A 220 Volt Wiring']);
same(['TDS', 'Section V'], ['TDS', 'V']);
same(['SPQ', 'SPQ 7F'], ['SPQ', '7F']);
same(['SPQ', 'Item 13B(2)'], ['SPQ', '13B(2)']);
// Different items never merge.
differ(['SPQ', '7F'], ['SPQ', '17F']);
differ(['SPQ', '7F'], ['SPQ', '7F(1)']);
differ(['TDS', 'II A 220 Volt Wiring'], ['TDS', 'II A Exhaust Fan(s)']);
differ(['FHDS', '2C(4)'], ['FHDS', '2C(5)']);
// Different WORDS stay different: no list of names says "seller signature" is V.
differ(['TDS', 'seller signature'], ['TDS', 'V']);

// The union keeps one flag per question, so both reads count for it.
const readA = [{ form: 'FHDS', item: 'Section 2', issue: 'unanswered' }, { form: 'TDS', item: 'C3', issue: 'unanswered' }];
const readB = [{ form: 'FHDS', item: '2', issue: 'unanswered' }];
const merged = I.unionReviewFlags([readA, readB]);
assert.strictEqual(merged.length, 2, 'FHDS Section 2 and FHDS 2 are one question');
const count = (f) => [readA, readB].filter((r) => r.some((g) => I.reviewFlagKey(g) === I.reviewFlagKey(f))).length;
assert.strictEqual(count(merged[0]), 2, 'both reads count for it');
assert.strictEqual(count(merged[1]), 1, 'C3 is still one read');
n += 3;

console.log(`all ${n} item-code checks pass`);

// MOST READS AGREE (a third read, 2026-12-03): 2 of 2, 2 of 3, 3 of 3; with two reads, both, as before.
for (const [c, t, want] of [[2, 2, true], [1, 2, false], [2, 3, true], [3, 3, true], [1, 3, false], [1, 1, false]]) {
  assert.strictEqual(I.readsAgree({ pass_count: c, pass_total: t }), want, `${c} of ${t}`);
}
console.log('most-reads-agree checks pass');
