// checks/counter-chain.js
//
// Pins the counter-chain consistency check without a PDF or a model.
//   node checks/counter-chain.js
//
// The first case is the shape of the packet that made this check exist
// (10724 Wilshire #803, 2026-09-30), with PLACEHOLDER names: an SMCO #1
// written to a different buyer's offer, dated a day before this RPA, and a
// BCO #1 countering an SMCO #1 dated days later - the right one, absent. The
// audit transcribed all of it and still called the packet signature-complete.
// All three must be caught; a clean chain must produce nothing.

const { checkCounterChain, applyCounterChain, _internal } = require('../netlify/functions/lib/counter-chain.js');
const { isoDate, sameParty, propertyKey, counterRef } = _internal;

let failed = 0;
function ok(label, got, want) {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) { failed++; console.error(`FAIL  ${label}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`); }
  else console.log(`pass  ${label}`);
}
const issues = (r) => r.findings.map((f) => `${f.location}: ${f.issue}`);

// ---- pieces -------------------------------------------------------------
ok('date: 09/18/2026', isoDate('09/18/2026'), '2026-09-18');
ok('date: 9/18/26', isoDate('9/18/26'), '2026-09-18');
ok('date: September 19, 2026', isoDate('September 19, 2026'), '2026-09-19');
ok('date: Sept 23 2026', isoDate('Sept 23 2026'), '2026-09-23');
ok('date: BLANK', isoDate('BLANK'), null);

ok('party: same people, other order', sameParty('Alex Rivera, Jordan Kim', 'Jordan Kim and Alex Rivera'), true);
ok('party: trust vs trustee', sameParty('Robin Q. Doe Living Trust (2/8/2000)', 'Robin Q Doe, Trustee'), true);
ok('party: one of two buyers named', sameParty('Alex Rivera, Jordan Kim', 'Alex Rivera'), true);
ok('party: and/or assignee', sameParty('Alex Rivera', 'Alex Rivera and/or Assignee'), true);
ok('party: a stranger trust', sameParty('Alex Rivera, Jordan Kim', 'The Casey Stranger Living Trust'), false);
ok('party: "Living Trust" alone is not a match', sameParty('The Pat Q Living Trust', 'The Casey Stranger Living Trust'), false);

ok('property: Boulevard vs Blvd, unit', propertyKey('100 Example Boulevard, Los Angeles, CA 90024'), propertyKey('100 Example Blvd #803, Los Angeles'));
ok('property: different street', propertyKey('100 Example Blvd') === propertyKey('100 Other Ave'), false);

ok('ref: Purchase Agreement', counterRef('Purchase Agreement').form, 'RPA');
ok('ref: SMCO No. 1', counterRef('Seller Multiple Counter Offer No. 1'), { form: 'SMCO', number: '1' });
ok('ref: SCO #2', counterRef('Seller Counter Offer No. 2'), { form: 'SCO', number: '2' });
ok('ref: BCO No. 1', counterRef('Buyer Counter Offer No. 1'), { form: 'BCO', number: '1' });

// ---- the Wilshire shape -------------------------------------------------
const rpa = {
  date_prepared: 'September 19, 2026',
  buyer: 'Alex Rivera, Jordan Kim',
  seller: 'Sam Seller',
  property: '100 Example Boulevard, Los Angeles, CA 90024',
};
const wilshire = {
  rpa,
  counters: [
    {
      form: 'BCO', number: '1', packet_position: 1, date: 'September 24, 2026',
      counters: 'Seller Multiple Counter Offer No. 1', dated: 'September 23, 2026',
      property: '100 Example Boulevard, Los Angeles, CA 90024', buyer: 'Alex Rivera, Jordan Kim', seller: 'Sam Seller',
    },
    {
      form: 'SMCO', number: '1', packet_position: 2, date: '09/18/2026',
      counters: 'Purchase Agreement', dated: '09/18/2026',
      property: '100 Example Blvd 803, Los Angeles, CA 90024', buyer: 'The Casey Stranger Living Trust', seller: 'Sam Seller',
    },
  ],
};
const w = checkCounterChain(wilshire);
ok('wilshire: exactly three flags', w.findings.length, 3);
ok('wilshire: flags', issues(w).sort(), [
  "BCO #1 header: \"Dated\" does not match SMCO #1's date",
  "SMCO #1 header: \"Dated\" does not match the RPA's Date Prepared",
  "SMCO #1 header: Buyer on the counter is not the RPA's buyer",
].sort());
ok('wilshire: action lines match findings', w.actions.length, 3);
ok('wilshire: no em dashes in action lines', w.actions.some((a) => /[—–]/.test(a)), false);

// The run WITHOUT the SMCO: BCO #1 counters an SMCO that is not there.
const noSmco = checkCounterChain({ rpa, counters: [wilshire.counters[0]] });
ok('no smco: the missing counter is flagged', issues(noSmco), ['BCO #1 header: Counters SMCO #1, which is not in the packet']);

// A clean chain: SCO #1 counters the RPA, BCO #1 counters SCO #1, all agree.
const clean = checkCounterChain({
  rpa,
  counters: [
    { form: 'BCO', number: '1', date: '09/22/2026', counters: 'Seller Counter Offer No. 1', dated: '9/21/2026', property: '100 Example Blvd', buyer: 'Jordan Kim and Alex Rivera', seller: 'Sam Seller' },
    { form: 'SCO', number: '1', date: 'September 21, 2026', counters: 'Purchase Agreement', dated: '09/19/2026', property: '100 Example Boulevard', buyer: 'Alex Rivera, Jordan Kim', seller: 'Sam Seller' },
  ],
});
ok('clean chain: nothing flagged', clean.findings, []);

// A BLANK field is N2's finding already: not reported twice here.
const blanks = checkCounterChain({ rpa, counters: [{ form: 'SCO', number: '1', date: 'BLANK', counters: 'Purchase Agreement', dated: 'BLANK', property: 'BLANK', buyer: 'BLANK', seller: 'BLANK' }] });
ok('blank fields: left to N2', blanks.findings, []);

// Wrong property.
const wrongProperty = checkCounterChain({ rpa, counters: [{ form: 'SCO', number: '1', date: '9/20/2026', counters: 'Purchase Agreement', dated: '9/19/2026', property: '200 Other Avenue', buyer: 'Alex Rivera', seller: 'Sam Seller' }] });
ok('wrong property: flagged', issues(wrongProperty), ["SCO #1 header: Property on the counter is not the RPA's property"]);

// ---- the Loadstone shape (3637 Loadstone Dr, 2026-10-01), placeholder names --
// RPA 09/01 -> SCO #1 -> BCO #1 (09/03) -> SCO #2 (09/07, NO box checked,
// "dated 09/04") -> BCO #2 (09/08, expired) -> BCO #3 (09/29, revives; SCO
// number blank; "Addendum No. 1" checked) -> SCO #3 (09/30). The sellers also
// signed BCO #2 on 09/30 "subject to the attached SCO No. 2". The packet holds
// one addendum, Addendum - Generic No. 2. SCO #1 and #2 give ZIP 91360 for a
// 91403 property.
{
  const lrpa = { date_prepared: 'September 1, 2026', buyer: 'Alex Rivera, Jordan Rivera', seller: 'Sam Seller, Pat Seller', property: '200 Example Dr, Sherman Oaks, CA 91403' };
  const P = { buyer: 'Alex Rivera, Jordan Rivera', seller: 'Sam Seller, Pat Seller' };
  const good = '200 Example Dr, Sherman Oaks, CA 91403';
  const counters = [
    { form: 'SCO', number: '3', packet_position: 1, date: '09/30/2026', counters: 'Buyer Counter Offer No. 3', dated: '9/29/2026', property: good, ...P, accepted_subject_to: 'BLANK', addenda: 'BLANK' },
    { form: 'BCO', number: '3', packet_position: 2, date: 'September 29, 2026', counters: 'Seller Counter Offer No. BLANK', dated: 'September 7, 2026', property: good, ...P, accepted_subject_to: { checked: true, form: 'Seller Counter Offer', number: '3' }, addenda: 'Addendum No. 1' },
    { form: 'BCO', number: '2', packet_position: 3, date: 'September 8, 2026', counters: 'Seller Counter Offer No. 2', dated: 'September 7, 2026', property: good, ...P, accepted_subject_to: { checked: true, form: 'Seller Counter Offer', number: '2' }, addenda: 'BLANK' },
    { form: 'SCO', number: '2', packet_position: 4, date: '09/07/2026', counters: 'BLANK', dated: '09/04/2026', property: '200 Example Dr, Sherman Oaks , CA 91360', ...P, accepted_subject_to: 'BLANK', addenda: 'BLANK' },
    { form: 'BCO', number: '1', packet_position: 5, date: 'September 3, 2026', counters: 'Seller Counter Offer No. 1', dated: 'September 3, 2026', property: good, ...P, accepted_subject_to: 'BLANK', addenda: 'BLANK' },
    { form: 'SCO', number: '1', packet_position: 6, date: '09/03/2026', counters: 'BLANK', dated: '09/01/2026', property: '200 Example Dr, Sherman Oaks , CA 91360', ...P, accepted_subject_to: 'BLANK', addenda: 'BLANK' },
  ];
  const r = checkCounterChain({ rpa: lrpa, counters, addenda: [{ form: 'ADM-GEN', number: '2', date: '09/29/2026' }] });
  const got = issues(r).sort();
  ok('loadstone: every finding, and nothing else', got, [
    'BCO #2 header: Accepted subject to SCO #2, which came before it',
    'BCO #3 header: Attaches Addendum No. 1, which is not in the packet',
    'BCO #3 header: Two buyer counters in a row',
    'SCO #1 header: ZIP code on the counter is not the RPA\'s',
    'SCO #2 header: "Dated" matches no document in the packet',
    'SCO #2 header: ZIP code on the counter is not the RPA\'s',
  ].sort());
  ok('loadstone: SCO #2 points at BCO #1 and its real date',
    /BCO #1, dated 09\/03\/2026/.test(r.findings.find((f) => /SCO #2/.test(f.location) && /Dated/.test(f.issue)).detail), true);
  // The two quiet ones, said out loud: SCO #1 unchecked is a counter to the
  // RPA by the form's own wording, and its 09/01 is the RPA's date; BCO #3's
  // blank SCO number is N2's blank, because September 7 IS SCO #2's date.
  ok('loadstone: SCO #1 unchecked and dated the RPA is fine', got.some((g) => /^SCO #1 header: .*(Dated|box)/.test(g)), false);
  ok('loadstone: BCO #3 blank number is not compared to SCO #3', got.some((g) => /^BCO #3 header: .*Dated/.test(g)), false);

  // SCO #2 with the box unchecked but the date right (BCO #1's): the box.
  const boxOnly = counters.map((c) => (c.form === 'SCO' && c.number === '2' ? { ...c, dated: '09/03/2026' } : c));
  ok('loadstone: right date, box unchecked -> says check the box',
    issues(checkCounterChain({ rpa: lrpa, counters: boxOnly })).filter((g) => g.startsWith('SCO #2 header: N')),
    ['SCO #2 header: Neither box is checked, so it reads as a counter to the purchase agreement']);

  // THE FIRST LIVE RUN (v3), as the model actually transcribed it: SCO #3's
  // own header copied into its empty acceptance box, BCO #3's blank SCO
  // number filled in as 3, and SCO #2 given the form's printed default.
  {
    const live = counters.map((c) => {
      if (c.form === 'SCO' && c.number === '3') return { ...c, accepted_subject_to: 'Buyer Counter Offer No. 3' };
      if (c.form === 'BCO' && c.number === '3') return { ...c, counters: 'Seller Counter Offer No. 3' };
      if (c.form === 'SCO' && c.number === '2') return { ...c, counters: 'Purchase Agreement' };
      return c;
    });
    const lr = checkCounterChain({ rpa: lrpa, counters: live, addenda: [{ form: 'ADM-GEN', number: '2' }] });
    const lg = issues(lr);
    ok('live: an unchecked acceptance (old string shape) is not judged', lg.some((g) => /^SCO #3 header: Accepted/.test(g)), false);
    ok('live: also when the box is said to be empty',
      issues(checkCounterChain({ rpa: lrpa, counters: live.map((c) => (c.form === 'SCO' && c.number === '3' ? { ...c, accepted_subject_to: { checked: false, form: 'Buyer Counter Offer', number: '3' } } : c)) })).some((g) => /^SCO #3 header: Accepted/.test(g)), false);
    ok('live: BCO #3 filled-in number -> points to SCO #2 by its date',
      lg.filter((g) => g.startsWith('BCO #3 header: Counter number')), ['BCO #3 header: Counter number does not fit: its date is SCO #2\'s']);
    ok('live: and the action says No. 2',
      /to No\. 2\./.test(lr.actions[lr.findings.findIndex((f) => /Counter number/.test(f.issue))]), true);
    ok('live: SCO #2 read as "Purchase Agreement" still names BCO #1',
      lr.findings.filter((f) => /^SCO #2/.test(f.location) && /Dated/.test(f.issue)).map((f) => /BCO #1, dated 09\/03\/2026/.test(f.detail)), [true]);
    ok('live: BCO #2 real acceptance still caught', lg.includes('BCO #2 header: Accepted subject to SCO #2, which came before it'), true);
  }

  // The acceptance box, read literally (v5). "[X]" counts, "[ ]" never does,
  // even with a stray checked:true beside it.
  {
    const withBox = (box, checked) => counters.map((c) => (c.form === 'BCO' && c.number === '2'
      ? { ...c, accepted_subject_to: { box, checked, form: 'Seller Counter Offer', number: '2' } } : c));
    const caught = (box, checked) => issues(checkCounterChain({ rpa: lrpa, counters: withBox(box, checked) })).includes('BCO #2 header: Accepted subject to SCO #2, which came before it');
    ok('box "[X]" with checked:false is still caught', caught('[X]', false), true);
    ok('box "[x]" is caught', caught('[x]', undefined), true);
    ok('box "[ ]" is not, even with checked:true', caught('[ ]', true), false);
    ok('no box, checked:true is caught (v4 shape)', caught('', true), true);
  }
  // However the model words "nothing checked", it is the same reading.
  for (const v of ['BLANK', 'None checked', 'Neither box checked', '']) {
    ok(`ref: "${v}" is unstated`, counterRef(v).form, 'UNSTATED');
  }
  // No addenda transcribed at all (an older audit) -> C7 stays silent.
  ok('loadstone: no addenda list, no addendum finding',
    issues(checkCounterChain({ rpa: lrpa, counters })).some((g) => /Addendum/.test(g)), false);
}

// ---- "BLANK" with an explanation after it (2026-12-18) -------------------
// The RPA's seller lines were empty and the model said so in a sentence; every
// counter was then accused of naming a different seller.
const noted = {
  rpa: { ...rpa, seller: 'BLANK (Section 33D printed-name field is blank; seller identified elsewhere in packet as SAMPLE FAMILY TRUST)' },
  counters: [
    { form: 'SCO', number: '1', packet_position: 1, date: '09/22/2026', counters: 'Buyer Counter Offer No. 1', dated: '09/21/2026', property: rpa.property, buyer: rpa.buyer, seller: 'SAMPLE FAMILY TRUST' },
    { form: 'BCO', number: '1', packet_position: 2, date: '09/21/2026', counters: 'Seller Multiple Counter Offer No. 1', dated: '09/20/2026', property: rpa.property, buyer: rpa.buyer, seller: 'SAMPLE FAMILY TRUST' },
    { form: 'SMCO', number: '1', packet_position: 3, date: '09/20/2026', counters: 'Purchase Agreement', dated: '09/19/2026', property: rpa.property, buyer: rpa.buyer, seller: 'SAMPLE FAMILY TRUST' },
  ],
};
ok('blank with a note: no different-seller flags', issues(checkCounterChain(noted)), []);
const strangerToo = { ...noted, counters: noted.counters.map((c) => (c.form === 'SMCO' ? { ...c, buyer: 'Casey Stranger' } : c)) };
ok("blank with a note: another buyer's SMCO is still flagged", issues(checkCounterChain(strangerToo)), ["SMCO #1 header: Buyer on the counter is not the RPA's buyer"]);
const namedBlank = { rpa: { ...rpa, seller: 'Blank Family Trust' }, counters: [{ ...noted.counters[2] }] };
ok('a seller whose name is Blank is a name', issues(checkCounterChain(namedBlank)), ["SMCO #1 header: Seller on the counter is not the RPA's seller"]);

// ---- folded into the audit ---------------------------------------------
const part = {
  prose: 'The packet is signature-complete.',
  structured: { overall_status: 'complete', summary: 'Signature-complete.', findings: [], action_items: [], transcription: wilshire },
};
applyCounterChain(part);
ok('applied: status is issues_found', part.structured.overall_status, 'issues_found');
ok('applied: summary leads with the chain problem', part.structured.summary.startsWith('Counter chain problem:'), true);
ok('applied: findings first', part.structured.findings.length, 3);
ok('applied: action items', part.structured.action_items.length, 3);
ok('applied: prose shows the check', part.prose.includes('## Counter chain check'), true);

const cleanPart = { prose: 'ok', structured: { overall_status: 'complete', summary: 'Clean.', findings: [], action_items: [], transcription: { rpa, counters: [] } } };
applyCounterChain(cleanPart);
ok('applied, no counters: untouched', [cleanPart.structured.overall_status, cleanPart.prose], ['complete', 'ok']);
ok('applied, unparsed audit: no crash', applyCounterChain({ prose: 'x', structured: null }).findings, []);

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall counter-chain checks pass');
