// checks/review-flag-rules.js: answers we never send back for revision.
// Megan, 2026-11-24 (2238 W 28th St): the Earthquake statement ("as long as
// they check the boxes we are fine. we look super AI doing that") and the
// "additional dwelling units" header box: still asked, but as ONE line naming the page 1 box.
const assert = require('assert');
const { isEarthquakeStatement: eq, isHeaderAduBox: adu, aduHeaderBox } = require('../netlify/functions/lib/intake-steps.js');
const { onePerQuestion } = require('../netlify/functions/lib/agent-voice.js');

for (const f of ['Earthquake', 'Residential Earthquake Risk Disclosure Statement', 'RERDS', 'EQ']) assert.ok(eq(f), f);
for (const f of ['TDS', 'SPQ', 'Environmental Hazards and Earthquake Safety Booklet Receipt']) assert.ok(!eq(f), f);

assert.ok(adu({ form: 'SPQ', item: 'additional dwelling units', reason: 'the TDS header box for a property with additional dwelling units is checked' }));
assert.ok(adu({ form: 'SPQ', item: 'ADU box', reason: 'the matching SPQ page 1 header box is unchecked' }));
assert.ok(!adu({ form: 'SPQ', item: '8E', reason: 'ADU built without a permit' }), 'the ADU answer itself is still reviewed');
assert.ok(!adu({ form: 'TDS', item: 'C12', reason: 'HPOZ noted' }));
// The two ADU header flags become ONE ask that names the box (Megan: "there is no reference to what question").
const two = [
  { form: 'SPQ', item: 'additional dwelling units', marked: 'blank', should_be: 'Yes', reason: 'the TDS header box ... is checked, and SPQ 8E discloses a permitted ADU', other_form: 'TDS' },
  { form: 'SPQ', item: 'ADU box', marked: 'blank', should_be: '', reason: 'the matching SPQ page 1 header box is unchecked', other_form: 'TDS' },
].map(aduHeaderBox);
const one = onePerQuestion(two);
assert.strictEqual(one.length, 1);
assert.strictEqual(one[0].item, 'page 1 "Additional Dwelling Units" box');
assert.strictEqual(one[0].should_be, 'checked');
assert.strictEqual(one[0].fixed_line, 'SPQ Top of page (above section 1): box to be checked since there are additional dwelling units.')
// The writer never rewords it, and it is said once.
require('../netlify/functions/lib/agent-voice.js').writeAsks(one, { call: async () => { throw new Error('the writer must not be called') } })
  .then((lines) => {
    assert.deepStrictEqual(lines, ['SPQ Top of page (above section 1): box to be checked since there are additional dwelling units.'])
    console.log('review-flag-rules: Earthquake statement never chased; the ADU header box in Megan\'s words')
  })
  .catch((e) => { console.error('FAIL', e.message); process.exitCode = 1 })

// 231 S Orchard Dr (Edelyn, 2026-12-02): a "no explanation" only one read saw, with an overflow addendum in the package, goes to VERIFY.
{
  const R = require('../netlify/functions/disclosure-intake-check-background.js')._internal;
  const flags = [{ form: 'TDS', item: 'II A Not in operating condition', issue: 'yes_no_explanation', pass_count: 1, pass_total: 2 }];
  const { scanUnconfirmed } = R.routeUnconfirmedFlags(flags, { hasAddendum: true });
  if (scanUnconfirmed.length !== 1 || flags[0].issue !== 'scan_unconfirmed') { console.error('FAIL one-read no-explanation with a TOA should go to VERIFY'); process.exit(1); }
  const agreed = [{ form: 'TDS', item: 'C9', issue: 'yes_no_explanation', pass_count: 2, pass_total: 2 }];
  R.routeUnconfirmedFlags(agreed, { hasAddendum: true });
  if (agreed[0].issue !== 'yes_no_explanation') { console.error('FAIL an agreed no-explanation is still chased'); process.exit(1); }
  console.log('review-flag-rules: a one-read "no explanation" with an addendum goes to VERIFY; an agreed one is still chased');
}

// 231 S Orchard Dr (Megan, 2026-12-02: "this response in general is PSYCHOTIC"): what stays out of the buyer-side email.
{
  const R = require('../netlify/functions/disclosure-intake-check-background.js')._internal;
  const S = require('../netlify/functions/lib/intake-steps.js');
  const cut = (f) => R.isSolarDetailAsk(f) || R.isRecordsVsAnswer(f);
  const out = [
    { form: 'SPQ', item: '5B', issue: 'answer_contradicts_package', reason: 'the LA Solar Group Change Order dated 12/22/2021 is in the package' },
    { form: 'SPQ', item: '7E', issue: 'answer_contradicts_package', reason: 'the Residential Earthquake Risk Disclosure Statement is in the package' },
    { form: 'SPQ', item: '8B', issue: 'answer_contradicts_package', other_form: 'SOLAR', reason: 'the SOLAR questionnaire states the system is under a PPA with $619 monthly payments' },
    { form: 'SOLAR', item: '3E', issue: 'explanation_unclear', reason: 'the transfer fee is not described' },
    { form: 'SOLAR', item: '3H', issue: 'detail_incomplete', reason: 'number of panels not provided' },
    { form: 'SOLAR', item: '5A', issue: 'answer_contradicts_package', reason: 'MLS indicates otherwise' },
  ];
  const kept = [
    { form: 'SPQ', item: '13E', issue: 'answer_contradicts_package', other_form: 'SPQ', reason: 'the seller discloses in SPQ 6L that the backyard water feature pump is broken' },
    { form: 'SOLAR', item: '3B(2)', issue: 'unanswered', reason: 'left unanswered' },
    { form: 'TDS', item: 'C9', issue: 'yes_no_explanation', reason: 'marked Yes with no explanation' },
  ];
  for (const f of out) if (!cut(f)) { console.error('FAIL should stay out of the agent email:', f.form, f.item); process.exit(1); }
  for (const f of kept) if (cut(f)) { console.error('FAIL should still be asked:', f.form, f.item); process.exit(1); }
  if (!S.isHeaderAduBox({ item: 'TDS Additional units', reason: 'marked blank' })) { console.error('FAIL "Additional units" is the ADU header box'); process.exit(1); }
  console.log('review-flag-rules: the buyer-side email leaves out solar detail and records-vs-answer asks (Orchard)');
}
