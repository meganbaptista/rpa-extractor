// checks/package-contract-and-identify.js
//
// The buyer package rules of 2026-12-03, on made-up files:
//   node checks/package-contract-and-identify.js
const assert = require('assert');
const P = require('../netlify/functions/lib/package-plan');
const A = require('../netlify/functions/lib/package-assemble');
const I = require('../netlify/functions/lib/package-inputs');
let n = 0;
const ok = (label, fn) => { fn(); n++; console.log(`pass  ${label}`); };

const contract = { n: 0, name: 'Executed contract.pdf', pages: 20, forms: [
  { name: 'SELLER COUNTER OFFER No. 1', code: 'SCO', pages: [1, 2] },
  { name: 'CALIFORNIA RESIDENTIAL PURCHASE AGREEMENT AND JOINT ESCROW INSTRUCTIONS', code: 'RPA', pages: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] },
  { name: 'FAIR HOUSING AND DISCRIMINATION ADVISORY', code: 'FHDA', pages: [20] }] };
const disclosures = { n: 1, name: 'Disclosures.pdf', pages: 30, forms: [
  { name: '', code: '', pages: [1, 2, 3, 4] },
  { name: 'REAL ESTATE TRANSFER DISCLOSURE STATEMENT', code: 'TDS', pages: [5, 6, 7] },
  { name: 'SELLER PROPERTY QUESTIONNAIRE', code: 'SPQ', pages: [8, 9, 10, 11, 12] },
  { name: 'REAL ESTATE TRANSFER DISCLOSURE STATEMENT', code: 'TDS', pages: [13, 14, 15] },
  { name: 'Natural Hazard Disclosure Report Summary', code: '', pages: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30] }] };

ok('a file holding the purchase agreement and no seller disclosures is the executed contract', () => {
  assert.strictEqual(P.isExecutedContractFile(contract), true);
  assert.strictEqual(P.isExecutedContractFile(disclosures), false);
  assert.strictEqual(P.isExecutedContractFile({ forms: [...contract.forms, { code: 'TDS', name: 'TDS', pages: [21] }] }), false, 'a combined file is planned form by form');
});

const plan = P.planPackage({
  files: [contract, disclosures], extras: [], dropIns: {}, flags: {},
  identified: { 1: [
    { code: 'XDA', name: 'Buyer Disclosure Addendum (Builder)', signed: '', document: 'Disclosures.pdf', pages: '1-4' },
    { code: 'EHB Receipt', name: 'Earthquake/Environmental Hazards Booklet Receipt', signed: '12/1/2026', document: 'Disclosures.pdf', pages: '29-29' },
  ] },
  priorSale: { 1: [13, 14, 15] },
});
const labels = plan.units.map((u) => u.label);
ok('nothing from the executed contract goes in', () => assert.ok(!plan.units.some((u) => u.src.n === 0), labels.join(' | ')));
ok("a previous sale's copy is left out, this sale's stays (once)", () => {
  assert.strictEqual(labels.filter((l) => /TRANSFER DISCLOSURE/.test(l)).length, 1);
  assert.ok(plan.leftOut.some((l) => /previous sale/.test(l.why)));
});
ok("a previous sale's forms go to the buyer separately as a seller document", () => {
  const prior = plan.attachments.find((x) => /Previous Sale/.test(x.name));
  assert.ok(prior && prior.src.pages.join() === '13,14,15', JSON.stringify(plan.attachments));
});
ok('a blank NHD statement page stays out; a signed one stays in', () => {
  const nhdFile = { n: 1, name: 'Disclosures.pdf', pages: 10, forms: [
    { name: 'REAL ESTATE TRANSFER DISCLOSURE STATEMENT', code: 'TDS', pages: [1, 2, 3] },
    { name: 'NATURAL HAZARD DISCLOSURE STATEMENT', code: '', pages: [4] },
    { name: 'Natural Hazard Disclosure Report Summary', code: '', pages: [5, 6, 7, 8, 9, 10] }] };
  const ids = (signed) => ({ 1: [{ code: 'NHD Receipt', name: 'Natural Hazard Disclosure Statement Signature Page', signed, seller: '', document: 'Disclosures.pdf', pages: '4-4' }] });
  const blank = P.planPackage({ files: [nhdFile], extras: [], dropIns: {}, flags: {}, identified: ids('') });
  assert.ok(!blank.units.some((u) => /NATURAL HAZARD DISCLOSURE STATEMENT/i.test(u.label)), blank.units.map((u) => u.label).join(' | '));
  const signed = P.planPackage({ files: [nhdFile], extras: [], dropIns: {}, flags: {}, identified: ids('12/1/2026') });
  assert.ok(signed.units.some((u) => /NATURAL HAZARD DISCLOSURE STATEMENT/i.test(u.label)), signed.units.map((u) => u.label).join(' | '));
});
ok("an untitled document takes identify's name and goes with the TDS/SPQ", () => {
  const u = plan.units.find((x) => /Disclosure Addendum/.test(x.label));
  assert.ok(u && u.section === P.SECTION.SELLER, labels.join(' | '));
});
ok('a form the seller signed inside a vendor report is pulled into the package', () => {
  assert.ok(labels.some((l) => /Booklet Receipt/.test(l)), labels.join(' | '));
  const nhd = plan.attachments.find((a) => /Natural Hazard/.test(a.name));
  assert.ok(nhd && !nhd.src.pages.includes(29));
});
ok('with no identify pages, nothing changes (the plain facts off)', () => {
  const p2 = P.planPackage({ files: [disclosures], extras: [], dropIns: {}, flags: {} });
  assert.strictEqual(p2.units.filter((u) => /TRANSFER DISCLOSURE/.test(u.label)).length, 2);
});

ok("the agent's zipForm file label is not the property; a real other address still is", () => {
  const stamp = 'Produced with Lone Wolf Transactions (zipForm Edition) 717 N Harwood St, Dallas, TX 75201 www.lwolf.com';
  const label = A.findWrongProperty([{ n: 1, texts: [{ num: 1, text: `WATER-CONSERVING ADVISORY Phone: Fax: 102 Sample Ave - Agent Name ${stamp}` }] }], '100 Sample Ave, Exampleville, CA 90000');
  assert.deepStrictEqual(label, []);
  const real = A.findWrongProperty([{ n: 1, texts: [{ num: 1, text: `Property Address: 102 Sample Ave, Exampleville, CA 90000 ${stamp}` }] }], '100 Sample Ave, Exampleville, CA 90000');
  assert.strictEqual(real.length, 1);
});

ok("Keeva's compliance tab reads like the Doc: codes, contract items, brokerage", () => {
  const k = I.fromKeeva({ disclosures: ['TDS', 'WFDA', 'Los Angeles County Local Area Disclosures'], purchase: ['RPA', 'AD-2', 'Counter Offers', 'BA AAA'], brokerage: 'Example Realty' });
  assert.deepStrictEqual(k.wantedCodes, ['TDS', 'WFDA']);
  assert.deepStrictEqual(k.contractItems.map((c) => c.code), ['RPA', 'AD', 'AAA']);
  assert.strictEqual(k.brokerage, 'Example Realty');
});

console.log(`\nall ${n} package checks pass`);
