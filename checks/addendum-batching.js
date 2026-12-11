// checks/addendum-batching.js
//
// A seller's addendum is reviewed beside the form it explains, whatever its file
// is called.   node checks/addendum-batching.js
// 20717 Burbank (2026-12-11): 18 files, so two batches. "ADDENDUM_TO_SPQ.pdf"
// went in the first and the SPQ in the second; SPQ 7D was asked for although the
// addendum said the rooms were painted.

const { PDFDocument, StandardFonts } = require('pdf-lib');
const { isAddendumFile, isAddendumForm, planBatches, markUnseenAddendum } = require('../netlify/functions/disclosure-intake-check-background.js')._internal;

let failed = 0;
function ok(label, got, want) {
  if (JSON.stringify(got) !== JSON.stringify(want)) { failed++; console.error(`FAIL  ${label}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`); }
  else console.log(`pass  ${label}`);
}

const TYPED = 'ADDENDUM TO SPQ\n* Plumbing *\nFull home repipe.\nThe rest of the interior rooms and ceiling were painted.';
const SPQ = 'SELLER PROPERTY QUESTIONNAIRE (C.A.R. Form SPQ, Revised 6/26)\nSPQ REVISED 6/26 (PAGE 1 OF 5)';
const LPD = 'LEAD-BASED PAINT AND LEAD-BASED PAINT HAZARDS DISCLOSURE, ACKNOWLEDGMENT AND ADDENDUM\n(C.A.R. Form LPD, Revised 6/26)\nLPD REVISED 6/26 (PAGE 1 OF 2)';
const ADM = 'ADDENDUM No. 1\n(C.A.R. Form ADM, Revised 6/25)\nADM REVISED 6/25 (PAGE 1 OF 1)';

ok('a typed addendum, second page with no heading', isAddendumFile([TYPED, 'Custom kitchen cabinetry.']), true);
ok('an ADM', isAddendumFile([ADM]), true);
ok('the SPQ itself is not one', isAddendumFile([SPQ]), false);
ok('the lead paint "Addendum" is not one', isAddendumFile([LPD]), false);
ok('a combined packet (SPQ + its addendum) is not one', isAddendumFile([SPQ, TYPED]), false);
ok('a long file is not one', isAddendumFile([TYPED, ...Array(20).fill('text')]), false);
ok('identify: the seller\'s own addendum', isAddendumForm({ code: 'SPQ-ADDENDUM', name: 'Addendum to Seller Property Questionnaire' }), true);
ok('identify: the LPD is not an addendum', isAddendumForm({ code: 'LPD', name: 'Lead-Based Paint Disclosure, Acknowledgment and Addendum' }), false);

const flags = () => [{ form: 'SPQ', item: '7D', issue: 'yes_no_explanation' }];
const spq = { code: 'SPQ', name: 'Seller Property Questionnaire' };
const add = { code: 'SPQ-ADDENDUM', name: 'Addendum to Seller Property Questionnaire (typed list)' };
const marked = (batches) => { markUnseenAddendum(batches); return batches.flatMap((b) => b.flags).map((f) => f.addendum_unseen || ''); };
ok('addendum in another batch: marked', marked([{ forms: [add], flags: [] }, { forms: [spq], flags: flags() }]), ['Addendum to Seller Property Questionnaire']);
ok('addendum in the same batch: the ask stands', marked([{ forms: [add], flags: [] }, { forms: [spq, add], flags: flags() }]), ['']);
ok('no addendum anywhere: the ask stands', marked([{ forms: [], flags: [] }, { forms: [spq], flags: flags() }]), ['']);

async function pdf(text) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  d.addPage().drawText(text, { x: 40, y: 700, size: 10, font, lineHeight: 14 });
  return Buffer.from(await d.save()).toString('base64');
}
(async () => {
  const other = await pdf('Market conditions advisory. General information for buyers and sellers about the market.');
  const docs = [{ name: 'ADDENDUM_TO_SPQ.pdf', base64: await pdf(TYPED) }];
  for (let i = 0; i < 16; i++) docs.push({ name: `advisory-${i}.pdf`, base64: other });
  docs.push({ name: 'Seller_Property_Questionnaire.pdf', base64: await pdf(SPQ) });
  const batches = (await planBatches(docs)).map((b) => b.map((d) => d.name));
  ok('more than one batch', batches.length > 1, true);
  ok('the addendum is in every batch', batches.every((b) => b.includes('ADDENDUM_TO_SPQ.pdf')), true);
  ok('no file is lost', new Set(batches.flat()).size, docs.length);
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall addendum-batching checks pass');
  process.exit(failed ? 1 : 0);
})();
