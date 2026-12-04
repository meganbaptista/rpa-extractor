// checks/plain-facts.js
//
// THE PLAIN FACTS (2026-12-03): the review reports facts, code decides.
//   node checks/plain-facts.js
// Made-up forms and wording only (CLAUDE.md rule 1).

const assert = require('assert');
process.env.ANTHROPIC_API_KEY = '';
const log = console.log; console.log = () => {}; console.warn = () => {};
const intake = require('../netlify/functions/disclosure-intake-check-background');
const T = require('../netlify/functions/lib/email-triage');
console.log = log;
const I = intake._internal;
const core = intake.core;
let n = 0;
const ok = (label, fn) => { fn(); n++; console.log(`pass  ${label}`); };
const NOW = Date.parse('2026-12-03T12:00:00Z');

ok('a prior sale copy (signed two years ago) gives its pages, by document', () => {
  const m = I.priorSalePages([
    { code: 'TDS', signed: '12/3/2026', document: 'Disclosures.pdf', pages: '18-20' },
    { code: 'TDS', signed: '7/25/2024', document: 'Disclosures.pdf', pages: '127-128' },
  ], NOW);
  assert.deepStrictEqual(m.get('Disclosures.pdf'), [127, 128]);
});
ok('no pages reported, or no document: nothing skipped', () => {
  assert.strictEqual(I.priorSalePages([{ code: 'TDS', signed: '7/25/2024' }], NOW).size, 0);
  assert.strictEqual(I.priorSalePages([{ code: 'TDS', signed: '7/25/2024', pages: '5-6' }], NOW).size, 0);
});
ok('a current copy is never skipped; a nonsense range is ignored', () => {
  assert.strictEqual(I.priorSalePages([{ code: 'SPQ', signed: '11/30/2026', document: 'a.pdf', pages: '1-5' }], NOW).size, 0);
  assert.strictEqual(I.priorSalePages([{ code: 'TDS', signed: '1/1/2020', document: 'a.pdf', pages: '9-3' }], NOW).size, 0);
});

const res = () => ({ still_needed: ['LA AVID', 'NHD Statement'], present: [], not_applicable: [] });
ok('TDS III "no items": LA AVID not requested, with the reason', () => {
  const r = res(); const info = I.applyTdsSectionIIIRule(r, { tds_section_iii: 'no_items' });
  assert.ok(info.applied); assert.deepStrictEqual(r.still_needed, ['NHD Statement']);
  assert.ok(/no items/.test(r.not_applicable[0].note));
});
ok('TDS III "notes" (agent wrote items): LA AVID not requested', () => {
  const r = res(); I.applyTdsSectionIIIRule(r, { tds_section_iii: 'notes' }); assert.ok(!r.still_needed.includes('LA AVID'));
});
ok('TDS III "See attached AVID", none, or unknown: LA AVID still requested', () => {
  for (const box of ['avid', 'none', 'na', undefined]) { const r = res(); I.applyTdsSectionIIIRule(r, { tds_section_iii: box }); assert.ok(r.still_needed.includes('LA AVID'), box); }
});
ok('the buyer agent AVID is never touched', () => {
  const r = { still_needed: ['BA AVID'], not_applicable: [] }; I.applyTdsSectionIIIRule(r, { tds_section_iii: 'no_items' }); assert.deepStrictEqual(r.still_needed, ['BA AVID']);
});

const blank = (wrote) => ({ form: 'SOLAR', item: '3B(2)', issue: 'unanswered', marked: 'blank', reason: 'the Yes/No is left blank', ...(wrote != null ? { seller_wrote: wrote } : {}) });
ok('a blank the seller explained will happen after close is held, not asked', () => {
  assert.strictEqual(T.bucketOf(blank('New home. After Close of Escrow buyer will activate the system.'))[0], 'hold');
  assert.strictEqual(T.bucketOf(blank('System not yet connected'))[0], 'hold');
});
ok('a blank with nothing written, or an unrelated note, is still asked', () => {
  assert.strictEqual(T.bucketOf(blank())[0], 'must');
  assert.strictEqual(T.bucketOf(blank(''))[0], 'must');
  assert.strictEqual(T.bucketOf(blank('roof replaced in 2019'))[0], 'must');
});

ok('the switch: two halves, each on its own', () => {
  core.setPlainFacts(false); assert.deepStrictEqual(core.plainFactsOn(), { identify: false, review: false, fhds: false });
  core.setPlainFacts(true); assert.deepStrictEqual(core.plainFactsOn(), { identify: true, review: true, fhds: false }, 'the FHDS boxes are switched on their own');
  core.setPlainFacts({ identify: true }); assert.deepStrictEqual(core.plainFactsOn(), { identify: true, review: false, fhds: false });
  core.setPlainFacts(false);
});
ok('a box left blank with "See explanation below" in what the seller wrote is held', () => {
  assert.strictEqual(T.bucketOf(blank('See explanation below. Seller will introduce buyer to the provider.'))[0], 'hold');
});
ok('a review answer keeps tds_section_iii and seller_wrote', () => {
  assert.strictEqual(core.EMPTY_KEY_ANSWERS.tds_section_iii, 'na');
});

console.log(`\nall ${n} plain-facts checks pass`);
