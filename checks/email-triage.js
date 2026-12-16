// checks/email-triage.js
//
// THE EMAIL TO THE LISTING SIDE, TRIAGED (lib/email-triage; Megan 2026-12-02,
// after 231 S Orchard Dr). Built from the shape of Orchard's real findings
// (placeholder detail text): what is asked, what is held back, what needs a
// human glance, the 5-topic limit, and the writer's checks.
//   node checks/email-triage.js

const assert = require('assert');
const T = require('../netlify/functions/lib/email-triage');

const flags = [
  { form: 'TDS', item: 'Additional units', issue: 'answer_contradicts_package', reason: 'the property has a detached ADU with its own meters and permit (SPQ 8E)', fixed_line: 'SPQ Top of page (above section 1): box to be checked since there are additional dwelling units.' },
  { form: 'SPQ', item: 'Additional units', issue: 'answer_contradicts_package', reason: 'the property has a detached ADU with its own meters and permit (SPQ 8E)', fixed_line: 'SPQ Top of page (above section 1): box to be checked since there are additional dwelling units.' },
  { form: 'SPQ', item: '5B', issue: 'answer_contradicts_package', reason: 'the solar change order and permit plans are in the package', document: 'the LA Solar Group Change Order' },
  { form: 'SPQ', item: '7E', issue: 'answer_contradicts_package', reason: 'the year built is 2022', document: 'the Residential Earthquake Risk Disclosure Statement' },
  { form: 'SPQ', item: '8B', issue: 'explanation_unclear', reason: '8B says no payments are owed, while the SOLAR questionnaire lists a PPA with $619 monthly payments' },
  { form: 'SPQ', item: '13B(2)', issue: 'explanation_unclear', reason: 'the explanation about drip irrigation and sprinklers does not identify which' },
  { form: 'SPQ', item: '13E', issue: 'answer_contradicts_package', reason: 'the seller discloses in SPQ 6L that the backyard water feature pump is broken' },
  { form: 'SOLAR', item: '3B(2)', issue: 'unanswered', reason: 'the net energy metering Yes/No box is left blank' },
  { form: 'SOLAR', item: '3H', issue: 'yes_no_explanation', reason: 'the system details are not provided', pass_count: 2, pass_total: 2 },
  { form: 'SOLAR', item: '5A', issue: 'answer_contradicts_package', reason: 'the MLS states the system is owned, while the seller indicates a PPA', pass_count: 1, pass_total: 2 },
  { form: 'SOLAR', item: '5C', issue: 'answer_contradicts_package', other_form: 'SPQ addendum (8B)', reason: 'the SPQ addendum says no payments are owed, while 5C lists $619 a month' },
  { form: 'SOLAR', item: '5D', issue: 'unanswered', reason: 'whether payment amounts vary is left blank' },
];
const verify = [
  { item: 'TDS II A', note: 'only one read missed an explanation, and an overflow addendum is in the package. Check it there before requesting.' },
  { item: 'SOLAR 3E', note: 'Obligations under the PPA; see paragraph 5. Only one read flagged it; check the PPA before requesting.' },
  { item: 'NHD seller signature', note: 'no seller signature date could be read. Check the signature line before requesting anything.' },
  { item: 'SFLS', note: 'Square footage differs between tax records (2,057) and MLS (3,727). Confirm the SFLS addresses this.' },
  { kind: 'addendum', form: 'SPQ', sub: '7A', sheet: 'Text Overflow Addendum No. 1 (SPQ)' },
  { kind: 'addendum', form: 'SPQ', sub: '7B', sheet: 'Text Overflow Addendum No. 1 (SPQ)' },
];

const t = T.triage({ flags, verify });
const names = t.topics.map((x) => x.name);
// BY FORM, in question order (Megan, 2026-12-11; Solar / Repairs / ADU headings before).
assert.deepStrictEqual(names, ['SPQ', 'SOLAR'], `topics: ${names.join(', ')}`);
assert.deepStrictEqual(t.topics[0].items.map((f) => f.item), ['Additional units', '5B', '13E'], 'page 1 first, then question order');
const solar = t.topics.flatMap((x) => x.items).map((f) => `${f.form} ${f.item}`);
for (const r of ['SPQ 5B', 'SOLAR 3B(2)', 'SOLAR 3H', 'SOLAR 5D']) assert.ok(solar.includes(r), `Solar asks ${r}`);
// Two forms that disagree with no fix the review can name go to a person (Megan, 2026-12-03: "When two forms conflict, send it to the glance list").
assert.ok(!solar.includes('SOLAR 5C') && t.glance.some((g) => /SOLAR 5C/.test(g.item)), 'SOLAR 5C against the SPQ addendum: a glance, not an ask');
// Standing rule 9 (2026-12-03): "could be more complete" is never an ask; SPQ 8B's explanation against the SOLAR form goes to a person.
assert.ok(!solar.includes('SPQ 8B') && t.glance.some((g) => /SPQ 8B/.test(g.item)), 'SPQ 8B (explanation against SOLAR): a glance');
assert.ok(!solar.includes('SOLAR 5A'), 'the MLS mismatch is held back');
// Approved rules (Megan, 2026-12-02, on trial): resolved without a person, recorded, never in the red box.
assert.ok(t.auto.some((h) => /SOLAR 5A/.test(h.item) && /MLS/.test(h.why)), 'SOLAR 5A auto-resolved: an MLS mismatch');
assert.ok(t.auto.some((h) => /13B\(2\)/.test(h.item)), 'SPQ 13B(2) auto-resolved: could say more');
assert.ok(/auto-resolved/.test(T.summaryOf({ ...t, written: true }).flags.join(' ')), 'the red box shows the auto-resolved count');
assert.ok(!JSON.stringify(t).includes('"7E"'), 'SPQ 7E vs the earthquake statement is never asked or listed');
assert.deepStrictEqual(t.glance.map((g) => g.item).sort(), ['NHD seller signature', 'SOLAR 3E', 'SOLAR 5C vs SPQ addendum (8B)', 'SPQ 8B', 'TDS II A'].sort(), 'check/confirm items (and a two-form conflict with no clear fix) are "Needs a human glance"; never the SFLS note (Megan 2026-10-12)');
// "Addendum No. ONE" is not the end of a sentence (9828 Easton, 2026-12-02: the line read "SPQ 8A: Addendum No.").
{
  const e = T.triage({ verify: [{ item: 'SPQ 8A', short: 'Addendum No. ONE discloses a 2023 roof leak (scanned page, look at the mark)' }] });
  assert.ok(/discloses a 2023 roof leak/.test(e.glance[0].why), 'kept past "No."');
}
assert.ok(t.auto.some((h) => /SPQ 7A, SPQ 7B/.test(h.item) && /explained on/.test(h.why)), 'rule 4: numbered addendum explanations, one auto-resolved line');
assert.strictEqual(t.trimmed, false);

// More than 5 topics: the top 5 go, the rest are held and the summary says so.
const many = T.triage({ flags: ['TDS', 'SPQ', 'AVID', 'FHDS', 'WCMD', 'WHSD', 'LPD'].map((form, i) => ({ form, item: `${i + 1}A`, issue: 'unanswered', reason: 'left blank' })) });
assert.strictEqual(many.topics.length, 5);
assert.strictEqual(many.trimmed, true);
assert.ok(many.held.filter((h) => /5-topic limit/.test(h.why)).length === 2);
assert.ok(T.summaryOf({ ...many, written: true }).flags.some((f) => /TRIMMED TO 5 TOPICS/.test(f)));

// The writer's checks.
const good = `Hi Alex! Thank you so much for sending these over. ${T.LEAD_IN}

**SPQ**
- Top of page 1 (above section 1): could the seller check the additional dwelling units box, since the property has a permitted ADU?
- SPQ 5B is marked No, but the solar change order is in the package. Could the seller take another look?
- SPQ 13E is marked No while 6L mentions the broken pump. Could the seller mark 13E Yes with a quick note?

**SOLAR**
- SOLAR 3B(2): the net energy metering box was left blank. Would you mind asking the seller to mark it?
- SOLAR 5D: the box for whether payments vary is blank. Could the seller fill that in?
- SOLAR 3H: the system details are still blank. Could the seller add them?

${T.SIGN_OFF}`;
assert.strictEqual(T.checkBody(good, t.topics), '', 'a good body passes');
assert.ok(/audit/.test(T.checkBody(good.replace('Thank you so much for sending these over.', 'The audit found these.'), t.topics)), 'never mentions an audit');
assert.ok(/not mentioned/.test(T.checkBody(good.replace('SOLAR 5D: ', ''), t.topics)), 'every finding is named');
assert.ok(/headings/.test(T.checkBody(good.replace('**SOLAR**\n', ''), t.topics)), 'one heading per topic');
assert.ok(/sign-off/.test(T.checkBody(good.replace(T.SIGN_OFF, 'Thanks!'), t.topics)), 'her sign-off');
// Her voice (Megan, 2026-12-02): warm opener, at most two exclamation points, no emojis, none of the stiff phrases, never "need".
assert.ok(/warm greeting/.test(T.checkBody(good.replace(/^Hi Alex! /, 'Hello Alex. '), t.topics)), 'opens warm');
assert.ok(/exclamation/.test(T.checkBody(good.replace('Could the seller add them?', 'Could the seller add them!'), t.topics)), 'at most two exclamation points');
assert.ok(/emoji/.test(T.checkBody(good.replace('quick note?', 'quick note? \u{1F60A}'), t.topics)), 'no emojis');
for (const bad of ['kindly', 'per the form', 'please have the seller', 'need', 'needed']) {
  assert.ok(/not her voice/.test(T.checkBody(good.replace('Could the seller fill that in?', `Could the seller ${bad} fill that in?`), t.topics)), `never "${bad}"`);
}
assert.strictEqual(T.humanAddendum('neither the item 7 line nor Addendum No. ONE (to TDS & SPQ) describes it'), 'neither the item 7 line nor Addendum 1 describes it');
assert.strictEqual(T.humanAddendum('ADDENDUM No. 2'), 'Addendum 2');
assert.ok(/Addendum No/.test(T.checkBody(good.replace('Could the seller fill that in?', 'Addendum No. ONE does not say. Could the seller fill that in?'), t.topics)), 'never "Addendum No. ONE"');
assert.strictEqual(T.softWords('the system details still need to be filled in'), 'the system details still should be filled in');
assert.ok(!/\bneed/i.test(T.plainBody('Jeremy', [{ name: T.MISSING, items: [{ form: 'NHD Statement', issue: 'missing_form' }] }, { name: 'SPQ', items: [{ form: 'SPQ', item: '7C', issue: 'yes_no_explanation', reason: '7C needs an explanation' }] }])), 'the plain body never says need');
assert.ok(/^Hi Jeremy! Thank you so much for sending these over\./.test(T.plainBody('Jeremy', [])), 'the plain body opens warm');

/*
  SHORT FORM NAMES PASS (Megan, 2026-12-11: 12 of 15 drafts since 12-07 went out
  in the backup wording because the list's whole line had to be in the email).
  Each: the compliance list's line, then ways a person writes it.
*/
{
  const withForms = (labels, bullets) => T.checkBody(`${T.openerFor('Sam')}\n\n**${T.MISSING}**\n${bullets.map((b) => `- ${b}`).join('\n')}\n\n${T.SIGN_OFF}`,
    [{ name: T.MISSING, items: labels.map((form) => ({ form, item: '', issue: 'missing_form' })) }]);
  const SHORT = [
    ['BIE (Buyer inspection elections)', 'BIE'],
    ['SFLS - If your brokerage does not require this form, please email us confirming this', "SFLS, or just let us know if your brokerage doesn't require it"],
    ['FHDS w. Boxes Checked in Sec 2 and YES Checked in Sec 3', 'FHDS, with the Section 2 boxes checked and Yes in Section 3'],
    ['FHDS - built 2010 or later, check that box in Sec 2, leave 2B + 2C blank, YES Checked in Sec 3', 'FHDS (built after 2010, so just that box in Section 2)'],
    ['RCSD-S Trust, please verify RPA sec. 34 for entity section to be filled out', 'RCSD-S for the trust'],
    ['RCSD-S LLC - Yes, please verify RPA sec. 34 for Entity section to be filled out', 'RCSD-S for the LLC'],
    ['SPQ 7E: Yes, property built prior to 1978', 'SPQ, with 7E marked Yes'],
    ['MCA - Market Conditions Advisory', 'MCA'],
    ['VLQ - Seller Vacant Land Questionnaire', 'VLQ'],
    ['Earthquake Booklet Receipt', 'Earthquake booklet receipt'],
    ['NHD Statement', 'Signed NHD Statement'],
  ];
  for (const [label, short] of SHORT) assert.strictEqual(withForms([label], [short]), '', `"${short}" is enough for "${label}"`);
  assert.ok(/not mentioned/.test(withForms(['NHD Statement', 'LA AVID'], ['NHD Statement'])), 'a form left out still fails');
  assert.ok(/not mentioned/.test(withForms(['NHD Statement'], ['NHD Receipt'])), 'a different form is not it');
  assert.ok(/not mentioned/.test(withForms([SHORT[1][0]], ['SFLS'])), 'the brokerage question may not be dropped');
  assert.ok(/not mentioned/.test(withForms(['TDS', 'TDS - TRIPLEX: 1 TDS for each unit or ALL units'], ['TDS'])), 'two lines for one form are told apart');
}
// Findings: ranges, TDS II A items by name, and words about the house (2026-12-11).
{
  const asks = (form, items, bullets, issue = 'unanswered') => T.checkBody(`${T.openerFor('Sam')}\n\n**${form}**\n${bullets.map((b) => `- ${b}`).join('\n')}\n\n${T.SIGN_OFF}`,
    [{ name: form, items: items.map((item) => ({ form, item, issue, reason: 'left blank' })) }]);
  assert.strictEqual(asks('SPQ', ['14A', '14B', '14C', '14D'], ['14A to 14D are blank. Could the seller answer those?']), '', 'a range names them all');
  assert.ok(/not in the findings/.test(asks('SPQ', ['14A', '14D'], ['14A to 14D are blank.'])), 'a range may not add a question');
  assert.strictEqual(asks('SPQ', ['7F(1)', '8E(2)'], ['7F(1) and 8E(2): Yes and No are both marked.']), '');
  assert.ok(/7A/.test(asks('SPQ', ['7A', '17A'], ['17A is blank.'])), '17A is not 7A');
  assert.strictEqual(asks('TDS', ['II A Automatic Garage Door Opener', 'II A Sprinklers', 'disclosure date'], ['The date at the top of page 1 is blank.', 'The automatic garage door opener count is blank.', 'The addendum mentions automated irrigation, so the sprinklers box should be checked.']), '', '"automatic" and "automated" about the house are fine');
  assert.ok(/Exhaust/.test(asks('TDS', ['II A 220 Volt Wiring', 'II A Exhaust Fan(s)'], ['II A: the 220 volt wiring location is blank.'])), 'one II A item does not stand for another');
  assert.ok(/audit/.test(asks('SPQ', ['6D'], ['6D was caught by our automated review.'])), 'never about us');
}
// A blank TDS Section III is always asked (Megan, 2026-12-11).
{
  const iii = (reason, extra = {}) => T.triage({ flags: [{ form: 'TDS', item: 'Section III', issue: 'verify_mismatch', reason, ...extra }] });
  const blank = iii("the TDS is present but Section III (the listing agent's Inspection Disclosure) has none of its three boxes checked; please have the listing agent complete Section III and resend the TDS");
  assert.strictEqual(blank.topics.length, 1, 'none of the boxes checked: asked');
  assert.ok(/Could the listing agent check one/.test(T.plainBody('Sam', blank.topics)));
  assert.strictEqual(iii('Section III is left blank', { issue: 'unanswered' }).topics.length, 1, 'left blank: asked');
  assert.strictEqual(iii('only TDS pages 1 and 2 of 3 are in the package, so Section III cannot be reviewed; please resend page 3').topics.length, 0, 'a "page 3 is missing" claim is not a blank Section III');
  assert.strictEqual(iii('TDS page 3 of 3 is not included in the package, so Section III cannot be confirmed').topics.length, 0);
  const good3 = `${T.openerFor('Sam')}\n\n**TDS**\n- Section III: no box is checked. Could the listing agent mark one?\n\n${T.SIGN_OFF}`;
  assert.strictEqual(T.checkBody(good3, blank.topics), '');
  assert.ok(/Section III/.test(T.checkBody(good3.replace('Section III: no', 'No'), blank.topics)), 'the written email may not drop it');
}
// The backup wording asks once, in the opening line (Megan, 2026-12-11), and says the fix.
{
  const plain = T.plainBody('Sam', t.topics);
  assert.strictEqual((plain.match(/with the seller\?/g) || []).length, 1, 'asked once');
  assert.ok(!/could you check with the seller/i.test(plain), 'never on a bullet');
  const both = T.plainBody('Sam', [{ name: 'SPQ', items: [{ form: 'SPQ', item: '7F(1)', issue: 'verify_mismatch', reason: 'Both Yes and No are marked on 7F(1); please mark one.' }, { form: 'SPQ', item: '7B', issue: 'answer_contradicts_package', should_be: 'Yes', reason: "an explanation is provided, so this should be marked Yes (the item 7 explanation 'A,B) See Addendum' references 7B)." }] }]);
  assert.ok(/- SPQ 7F\(1\): Yes and No are both marked; please pick one\.\n/.test(both), both);
  assert.ok(/- SPQ 7B: an explanation is provided, so this should be marked Yes\.\n/.test(both), both);
}

// The matching question by name (Megan, 2026-12-16): "The matching question SPQ 16A mentions ...", never "the SPQ mentions ...".
const twin = { form: 'TDS', item: 'C11', issue: 'answer_contradicts_package', should_be: 'Yes', other_form: 'SPQ', reason: 'the seller marked SPQ 16A Yes and explained there is a school playground right behind the property' };
const twinBody = (line) => `${T.openerFor('Sam')}\n\n**TDS**\n- ${line}\n\n${T.SIGN_OFF}`;
const vague = twinBody('C11: the SPQ mentions the school playground right behind the property. Should this be Yes so the two forms match?');
const named = twinBody('C11: The matching question SPQ 16A mentions the school playground right behind the property. Should this be Yes so the two forms match?');
{
  const on = [{ name: 'TDS', items: [twin] }];
  assert.strictEqual(T.checkBody(named, on), '', 'her wording passes');
  assert.ok(/matching question SPQ 16A/.test(T.checkBody(vague, on)), 'the other question has to be named');
  const q = (extra) => T.matchingQuestion({ ...twin, ...extra });
  assert.strictEqual(q({ form: 'SPQ', item: '15D', other_form: 'TDS', reason: 'the seller marked TDS C2 Yes' }), 'TDS C2', 'the other way round');
  assert.strictEqual(q({ other_form: 'SPQ 14A', reason: 'marked Yes there' }), 'SPQ 14A');
  assert.strictEqual(q({ item: 'II A Sprinklers', reason: 'SPQ 13B is marked Yes' }), '', 'a Section II A box is not a question');
  assert.strictEqual(q({ form: 'SPQ', item: '8A', other_form: 'TDS', reason: 'TDS Section II B marks Doors as defective' }), '', 'nor is Section II B');
  assert.strictEqual(q({ form: 'SPQ', item: '17G', other_form: 'FHDS', reason: 'FHDS Section 3A' }), '', 'only TDS against SPQ');
  assert.strictEqual(q({ reason: 'the seller discloses airport noise' }), '', 'no number in the finding, none made up');
}

(async () => {
  let tries = 0;
  const again = await T.composeEmail({ flags: [twin], firstName: 'Sam', call: async () => (tries++ ? named : vague), note: 'check' });
  assert.ok(again.written && tries === 2 && again.bodyText === named, 'a vague line is written again');
  const stuck = await T.composeEmail({ flags: [twin], firstName: 'Sam', call: async () => vague, note: 'check' });
  assert.ok(stuck.written, 'but it never costs her the written email');
  const ok = await T.composeEmail({ flags, verify, firstName: 'Alex', call: async () => good, note: 'check' });
  assert.strictEqual(ok.written, true);
  assert.ok(/2 topics and 6 checklist items in this email, \d+ items held back\./.test(ok.summary.head), ok.summary.head);
  assert.ok(/Needs a human glance/.test(ok.boxText) && /auto-resolved/.test(ok.boxText), 'summary lists the glance items and the auto-resolved count');
  assert.ok(/<strong>SOLAR<\/strong>/.test(ok.bodyHtml) && /<li/.test(ok.bodyHtml), 'bold headings and bullets in HTML');
  const bad = await T.composeEmail({ flags, verify, firstName: 'Alex', call: async () => 'Here is the audit result.', note: 'check' });
  assert.strictEqual(bad.written, false, 'a failed writer is never used');
  assert.ok(/WORDING COULD NOT BE WRITTEN/.test(bad.boxText), 'and the summary says so');
  assert.ok(/\*\*SOLAR\*\*/.test(bad.bodyText) && !/Could you update it to Yes/.test(bad.bodyText), 'the plain body is still grouped');
  // The exact reason is kept, shown and logged (Megan, 2026-12-11).
  assert.ok(bad.rejected.length === 3 && /bold headings/.test(bad.rejected[0]), 'every try and its reason');
  assert.ok(/Why: 0 bold headings/.test(bad.boxText), 'the red box says why');
  const down = await T.composeEmail({ flags, verify, firstName: 'Alex', call: async () => { throw new Error('529 overloaded'); }, note: 'check' });
  assert.ok(!down.written && /529 overloaded/.test(down.rejected[0]), 'a failed call is a reason too');
  // Only style left wrong after the last try: the written body is still better than the backup.
  const styled = await T.composeEmail({ flags, verify, firstName: 'Alex', call: async () => good.replace('quick note?', 'quick note if they need to?'), note: 'check' });
  assert.ok(styled.written && /not her voice/.test(styled.rejected[0]), 'style alone never costs her the written email');
  console.log('email-triage: Orchard asks 2 forms, holds the MLS and wording items, glances the checks, caps at 5, checks the wording');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
