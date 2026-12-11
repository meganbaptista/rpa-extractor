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
ok('a form every buyer receives is never evidence about the property, whichever form it is', () => {
  const { restsOnlyOnEveryBuyerForm } = require('../netlify/functions/lib/form-conditions');
  const only = [
    { form: 'SPQ', item: '14A', issue: 'verify_mismatch', reason: "a Buyers Homeowners' Association Advisory is in the package while the seller marked 14A No" },
    { form: 'SPQ', item: '10A', issue: 'answer_contradicts_package', reason: 'the Statewide Buyer and Seller Advisory discusses mold, so 10A should be Yes' },
    { form: 'TDS', item: 'C12', issue: 'answer_contradicts_package', document: 'MCA', reason: 'the MCA is included' },
  ];
  for (const f of only) assert.strictEqual(restsOnlyOnEveryBuyerForm(f), true, f.reason);
  assert.deepStrictEqual(answeredElsewhere(only), [], 'all dropped');
  const real = [
    { form: 'SPQ', item: '14A', issue: 'answer_contradicts_package', reason: 'the BHAA and the HOA dues statement show dues of $450 a month' },
    { form: 'SPQ', item: '6G', issue: 'answer_contradicts_package', reason: 'the BHAA is included and TDS C12 is marked Yes' },
    { form: 'SPQ', item: '10A', issue: 'answer_contradicts_package', reason: 'the SBSA is included and the home inspection report notes mold' },
  ];
  for (const f of real) assert.strictEqual(restsOnlyOnEveryBuyerForm(f), false, f.reason);
  assert.strictEqual(restsOnlyOnEveryBuyerForm({ form: 'SPQ', item: '6D', issue: 'unanswered', reason: 'neither box is checked' }), false, 'no advisory cited: not this rule');
});
ok('an unchecked TDS II A box is an answer, whatever the wording; asked only with evidence beyond the list', () => {
  const { uncheckedTdsBoxIsAnAnswer: u } = require('../netlify/functions/lib/form-conditions');
  const tds = (item, reason, extra = {}) => ({ form: 'TDS', item, issue: 'detail_incomplete', reason, ...extra });
  assert.strictEqual(u(tds('II A Garbage Disposal', 'the Garbage Disposal box is not checked while the Dishwasher box is')), true);
  assert.strictEqual(u(tds('II A Sump Pump', 'Sump Pump is left blank')), true);
  assert.strictEqual(u(tds('II A Pool/Spa Heater', 'Pool is checked but the Pool/Spa Heater and its type (Gas/Solar/Electric) are left blank.')), true, 'its own Gas/Solar/Electric words are not the SOLAR form');
  assert.strictEqual(u(tds('II A Pool', 'Pool is checked but the Pool/Spa Heater type (Gas/Solar/Electric) is left blank')), true, 'the same thing filed under "Pool" (2026-12-11)');
  assert.strictEqual(u(tds('II A Pool', 'Pool/Spa Heater is checked but its type is left blank')), false, 'the heater IS checked: its type is asked');
  // Still asked.
  assert.strictEqual(u(tds('II A 220 Volt Wiring', '220 Volt Wiring is checked, but the location is blank')), false, 'a checked box with its own detail blank');
  assert.strictEqual(u(tds('II A Water Heater', 'the Water Heater box is not checked, but SPQ 13 lists a water heater')), false, 'another form says it exists');
  assert.strictEqual(u(tds('II A Sprinklers', 'the Sprinklers box is not checked', { other_form: 'SPQ' })), false, 'another form named');
  assert.strictEqual(u(tds('II A Pool/Spa Heater', 'Pool/Spa Heater is blank, and the home inspection report notes a gas pool heater')), false, 'a report says it exists');
  assert.strictEqual(u({ form: 'SPQ', item: '13A', issue: 'unanswered', reason: '13A is left blank' }), false, 'only the TDS II A list');
});
ok('FHDS Section 2 only needs a mark: a cross-check between its lines or an explanation is never asked; a missing mark still is', () => {
  const { fhdsSection2BeyondAMark: m } = require('../netlify/functions/lib/form-conditions');
  const f = (item, issue, reason) => ({ form: 'FHDS', item, issue, reason });
  assert.strictEqual(m(f('2C(3)', 'answer_contradicts_package', 'on FHDS 2B(6) the seller indicates gutters without noncombustible covers')), true, 'the gutter cross-check');
  assert.strictEqual(m(f('2C (9)', 'yes_no_explanation', '2C(9) is marked Yes with no explanation')), true, 'an explanation for a Yes');
  assert.strictEqual(m(f('2B(4)', 'unanswered', 'neither Yes nor No is marked')), false, 'a missing mark is still asked');
  assert.strictEqual(m(f('3C', 'answer_contradicts_package', 'two 3C options')), false, 'Section 3 is not this rule');
  assert.strictEqual(m({ form: 'SPQ', item: '2C(3)', issue: 'answer_contradicts_package' }), false, 'another form');
});
ok('what an item asks about is data, matched by item code: off-subject asks dropped, mixed reasons kept to the subject', () => {
  const { offItsSubject, keptToItsSubject, ITEM_SUBJECTS } = require('../netlify/functions/lib/form-conditions');
  assert.ok(ITEM_SUBJECTS.some((r) => r.form === 'TDS' && r.item === 'C8'));
  const c8 = (item, reason) => ({ form: 'TDS', item, issue: 'answer_contradicts_package', reason });
  assert.strictEqual(offItsSubject(c8('C 8', 'a pipe under the sink leaked last year')), true, 'however the item is written');
  assert.strictEqual(offItsSubject(c8('C8', 'water ponds against the back wall after rain; drainage was regraded')), false, 'its own subject: kept');
  assert.strictEqual(offItsSubject(c8('C9', 'a pipe leaked')), false, 'an item not in the table is never touched');
  const kept = keptToItsSubject(c8('C8', 'the seller discloses water intrusion into the garage, and the drainage systems were corrected after the grading work.'));
  assert.ok(/drainage/.test(kept.reason) && !/garage|intrusion/.test(kept.reason), kept.reason);
});
ok('a cited attachment said to be missing goes to a person, in any wording and any length; what an attachment SAYS is still asked', () => {
  const { citesAnUnseenAttachment: u } = require('../netlify/functions/disclosure-intake-check-background.js').core;
  for (const reason of [
    'no attachment describing the energy or water efficiency work, the solar panels, the battery, the new windows and the insulation upgrades completed last spring is in the package',
    'the explanation says see attached list, but no list is in the package',
    'the improvements list referred to is missing',
    'the explanation refers to an attached sheet that cannot be found',
  ]) assert.strictEqual(u({ reason }), true, reason);
  assert.strictEqual(u({ reason: 'neither the form nor Addendum 1 says what the service is' }), false, 'what the addendum says: still asked');
  assert.strictEqual(u({ reason: 'marked Yes with no explanation on the form' }), false, 'no attachment cited: still asked');
});
ok('pairs never asked against each other are data, either way round, however the items are written', () => {
  const { pairNeverAsked: p, citedItems } = require('../netlify/functions/lib/form-conditions');
  const f = (form, item, rest) => ({ form, item, issue: 'answer_contradicts_package', ...rest });
  for (const tds of ['TDS B', 'TDS 2 B', 'TDS Section II B', 'TDS II B']) {
    assert.strictEqual(p(f('SPQ', '8A', { reason: `${tds} marks the doors as defective` })), true, tds);
  }
  assert.strictEqual(p(f('TDS', 'Section B', { other_form: 'SPQ 8A' })), true, 'the other way round');
  assert.strictEqual(p(f('SPQ', '10B', { reason: 'TDS C1 is marked No' })), true, 'the second pair');
  assert.strictEqual(p(f('SPQ', '10B', { reason: 'TDS C12 is marked No' })), false, 'C12 is not C1');
  assert.strictEqual(p(f('SPQ', '15D', { reason: 'TDS C2 shows shared walls' })), false, 'a pair not in the list: still asked');
  assert.deepStrictEqual(citedItems('per TDS Section II B and SPQ 8A').map((c) => `${c.form} ${c.code}`), ['TDS iib', 'SPQ 8a']);
});
console.log(`\nall ${n} form-conditions checks pass`);
