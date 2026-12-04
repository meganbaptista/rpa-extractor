// checks/form-conditions.js
//
// GROUP 2, the SPQ 7F rule made general (2026-12-03): what the form prints
// decides what is owed, matched by item code, for any question. Made-up flags.
//   node checks/form-conditions.js
const assert = require('assert');
const { followUpNotOwed, FOLLOW_UP_ONLY_IF_YES } = require('../netlify/functions/lib/form-conditions');
const { answeredElsewhere } = require('../netlify/functions/lib/intake-steps.js');
let n = 0;
const ok = (label, fn) => { fn(); n++; console.log(`pass  ${label}`); };

ok('the table is read off the form (SPQ 7F: Notes apply only if yes to F(1))', () => {
  assert.ok(FOLLOW_UP_ONLY_IF_YES.some((r) => r.form === 'SPQ' && r.item === '7F' && r.onlyIfYes.includes('7F(1)')));
});
ok('the sub-question answered No: the follow-up is not owed, however the item is written', () => {
  for (const item of ['7F', 'SPQ 7F', 'Item 7F', '7 F']) {
    assert.strictEqual(followUpNotOwed({ form: 'SPQ', item, issue: 'yes_no_explanation', reason: 'marked Yes with no explanation; 7F(1) is marked No' }), true, item);
  }
  assert.strictEqual(followUpNotOwed({ form: 'SPQ', item: '7F', issue: 'yes_no_explanation', reason: 'the follow-up about contractors is answered No' }), true, '"the follow-up" names it too');
});
ok('the sub-question answered Yes, or not said: still owed', () => {
  assert.strictEqual(followUpNotOwed({ form: 'SPQ', item: '7F', issue: 'yes_no_explanation', reason: '7F(1) is marked Yes but no list of improvements is attached' }), false);
  assert.strictEqual(followUpNotOwed({ form: 'SPQ', item: '7F', issue: 'yes_no_explanation', reason: 'marked Yes with no explanation' }), false);
});
ok('a question the form does not condition is never dropped by this rule', () => {
  assert.strictEqual(followUpNotOwed({ form: 'SPQ', item: '6G', issue: 'yes_no_explanation', reason: 'the follow-up is marked No' }), false);
  assert.strictEqual(followUpNotOwed({ form: 'TDS', item: '7F', issue: 'yes_no_explanation', reason: '7F(1) is marked No' }), false, 'same code, another form');
});
ok('a date said to fall after the form was signed goes to "Needs a human glance", on any question', () => {
  const late = (form, item) => ({ form, item, issue: 'explanation_unclear', reason: 'the explanation gives a date of 12/3/2026, after the 11/5/2026 date the seller signed the form' });
  const kept = answeredElsewhere([late('SPQ', '8E'), late('TDS', 'C4')]);
  assert.deepStrictEqual(kept.map((f) => f.route), ['glance', 'glance'], 'kept, routed to a person: not asked, not dropped');
  const t = require('../netlify/functions/lib/email-triage').triage({ flags: kept });
  assert.ok(t.glance.length === 2 && t.topics.length === 0, 'in the glance list, nothing in the email');
  assert.ok(/after the form was signed/.test(t.glance[0].why), t.glance[0].why);
  assert.strictEqual(answeredElsewhere([{ form: 'SPQ', item: '8E', issue: 'explanation_unclear', reason: 'the explanation does not say which unit' }]).length, 1, 'other unclear explanations are untouched here');
});
ok('permit copies count as sent when the package holds a permits document, on any question', () => {
  const ask = { form: 'TDS', item: 'C4', issue: 'detail_incomplete', reason: 'copies of the permits are not attached' };
  assert.deepStrictEqual(answeredElsewhere([ask], ['Disclosures.pdf', 'City Permits.pdf']), []);
  assert.strictEqual(answeredElsewhere([ask], ['Disclosures.pdf']).length, 1, 'no permits document: still asked');
});
console.log(`\nall ${n} form-conditions checks pass`);
