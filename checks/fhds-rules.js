// checks/fhds-rules.js
//
// THE FHDS RULES, from the form and its Decision Tree (Megan, 2026-12-03).
//   node checks/fhds-rules.js
const assert = require('assert');
const { fhdsDecisions } = require('../netlify/functions/lib/fhds-rules');
let n = 0;
const ok = (label, fn) => { fn(); n++; console.log(`pass  ${label}`); };
const deal = (o = {}) => ({ tds: true, yearBuilt: 1960, highFire: true, complianceDoc: false, ...o });
const box = (o = {}) => ({ box_2010: 'unchecked', unmarked_2b: [], unmarked_2c: [], a3: 'IS', b3: [], c3: [3], ...o });
const asks = (b, d) => fhdsDecisions(box(b), deal(d)).asks.map((a) => `${a.item}: ${a.reason}`);

ok('a correct form asks nothing', () => assert.deepStrictEqual(asks({}, {}), []));
ok('no TDS: neither paragraph is owed', () => assert.deepStrictEqual(asks({ a3: 'blank', unmarked_2b: [1] }, { tds: false }), []));
ok('not in a high fire zone: nothing is owed, nothing to a person', () => {
  const d = fhdsDecisions(box({ a3: 'blank', unmarked_2b: [1] }), deal({ highFire: false }));
  assert.deepStrictEqual([d.asks.length, d.glance.length], [0, 0]);
});
ok('Section 2: only before 2010; each unmarked line asked for a Yes or No', () => {
  assert.ok(asks({ unmarked_2c: [4, 5] }, {}).some((a) => /2C\(4\), 2C\(5\)/.test(a)));
  assert.deepStrictEqual(asks({ unmarked_2c: [4], box_2010: 'checked' }, { yearBuilt: 2015 }), [], '2010+ with the box checked: 2B/2C stay blank');
});
ok('built 2010 or later with the box unchecked: ask for the box', () => {
  assert.ok(asks({}, { yearBuilt: 2015 }).some((a) => /built on or after January 1, 2010/.test(a)));
});
ok('year unknown: Section 2 blanks go to a person', () => {
  const d = fhdsDecisions(box({ unmarked_2b: [2] }), deal({ yearBuilt: null }));
  assert.strictEqual(d.asks.length, 0); assert.ok(d.glance.some((g) => /2B\(2\)/.test(g.item)));
});
ok('Section 3: 3A blank asked; IS with no 3C asked; IS with 3C(1) asked', () => {
  assert.ok(asks({ a3: 'blank', c3: [] }, {}).some((a) => /^3A/.test(a)));
  assert.ok(asks({ a3: 'IS', c3: [] }, {}).some((a) => /no 3C option/.test(a)));
  assert.ok(asks({ a3: 'IS', c3: [1] }, {}).some((a) => /3C\(1\)/.test(a)));
});
ok('the Decision Tree: IS fits 3C(2)-(6); IS NOT fits (1) by default, (5), (6)', () => {
  for (const c of [2, 3, 4, 5, 6]) assert.ok(!asks({ a3: 'IS', c3: [c] }, { complianceDoc: true }).some((a) => /3C/.test(a)), `IS + 3C(${c})`);
  for (const c of [[], [5], [6]]) assert.ok(!asks({ a3: 'IS NOT', c3: c }, { complianceDoc: true }).some((a) => /3C/.test(a)), `IS NOT + ${c}`);
  for (const c of [2, 3, 4]) assert.ok(asks({ a3: 'IS NOT', c3: [c] }, {}).some((a) => new RegExp('does not have local area management, so please have the seller revisit their 3C\\(' + c + '\\) checkmark').test(a)), `IS NOT + 3C(${c}) contradicts`);
});
ok('3B(2) needs 3C(5) too; 3B(2) or 3C(5) asks for the compliance documentation when it is missing', () => {
  assert.ok(asks({ b3: [2], c3: [3] }, { complianceDoc: true }).some((a) => /3C\(5\) should be checked/.test(a)));
  assert.deepStrictEqual(fhdsDecisions(box({ c3: [5] }), deal()).stillNeeded.length, 1);
  assert.deepStrictEqual(fhdsDecisions(box({ c3: [5] }), deal({ complianceDoc: true })).stillNeeded.length, 0);
});
ok('fire zone unknown: Section 3 goes to a person, never asked', () => {
  const d = fhdsDecisions(box({ a3: 'blank', c3: [] }), deal({ highFire: null }));
  assert.strictEqual(d.asks.length, 0); assert.ok(d.glance.some((g) => /3A/.test(g.item)));
});
ok('nothing the email may quote says "need"', () => {
  const all = fhdsDecisions(box({ a3: 'IS NOT', c3: [2, 5], unmarked_2b: [1], b3: [2] }), deal({ yearBuilt: 1950 }));
  for (const a of all.asks) assert.ok(!/\bneed/i.test(a.reason), a.reason);
});
ok('3A IS NOT with an ordinance 3C box: her words, with "and myNHD" only when myNHD says no local zone', () => {
  const line = (d) => fhdsDecisions(box({ a3: 'IS NOT', c3: [2] }), deal(d)).asks.find((x) => x.item === '3C');
  assert.strictEqual(line({ localZone: 'OUT' }).fixed_line, 'FHDS: Per the seller and myNHD, property does not have local area management, so please have the seller revisit their 3C(2) checkmark. I think they could have left 3C(1) as default since there is no local ordinance.');
  assert.ok(/^FHDS: Per the seller, property/.test(line({ localZone: null }).fixed_line), 'no MyNHD answer: the seller alone');
  assert.ok(/revisit their 3C\(3\) and 3C\(4\) checkmarks/.test(fhdsDecisions(box({ a3: 'IS NOT', c3: [3, 4] }), deal()).asks.find((x) => x.item === '3C').fixed_line));
});
ok('myNHD disagreeing with 3A goes to a person, never asked', () => {
  const inZone = fhdsDecisions(box({ a3: 'IS NOT', c3: [] }), deal({ localZone: 'IN' }));
  assert.ok(inZone.glance.some((g) => /myNHD shows a local fire zone/.test(g.why)) && !inZone.asks.some((x) => x.item === '3A'));
  const outZone = fhdsDecisions(box({ a3: 'IS', c3: [3] }), deal({ localZone: 'OUT' }));
  assert.ok(outZone.glance.some((g) => /myNHD shows no local fire zone/.test(g.why)));
});
ok('the reads must agree: a box one read saw and the other did not goes to a person, never the email', () => {
  const { combineFhdsReads } = require('../netlify/functions/lib/fhds-rules');
  const reads = [box({ a3: 'IS', c3: [] }), box({ a3: 'blank', c3: [] })];
  const d = fhdsDecisions(combineFhdsReads(reads), deal());
  assert.ok(!d.asks.some((x) => /^3A|^3C/.test(x.item)), d.asks.map((x) => x.item).join(','));
  assert.ok(d.glance.some((g) => /two reads of the form disagree/.test(g.why)));
  const agree = combineFhdsReads([box({ a3: 'IS', c3: [] }), box({ a3: 'IS', c3: [] })]);
  assert.ok(fhdsDecisions(agree, deal()).asks.some((x) => /no 3C option/.test(x.reason)), 'both reads agree: asked');
  const lines = combineFhdsReads([box({ unmarked_2c: [4, 5] }), box({ unmarked_2c: [4] })]);
  const dl = fhdsDecisions(lines, deal());
  assert.ok(dl.asks.some((x) => /^2C\(4\)$/.test(x.item)) && dl.glance.some((g) => /2C\(5\)/.test(g.item)), 'line both saw asked, line one saw to a person');
});
console.log(`\nall ${n} fhds checks pass`);
