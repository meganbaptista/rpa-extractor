// checks/package-plan.js
//
// The buyer-package planner (lib/package-plan.js) on the page maps of two real
// deliveries Megan approved by hand on 2026-10-23 (titles and page spans only,
// no names): 2647 E Wilson Ave and 5733 E Stillwater Ave #2. Each check is a
// rule from the buyer-package rulebook that the hand builds had to get right.
//   node checks/package-plan.js

const P = require('../netlify/functions/lib/package-plan.js');
const wilson = require('./lib/plan-wilson.json');
const stillwater = require('./lib/plan-stillwater.json');
let failed = 0;
function ok(label, got, want) { if (got !== want) { failed++; console.error(`FAIL  ${label}: got ${got}, want ${want}`); } else console.log(`pass  ${label}`); }
const total = (f) => f.reduce((s, x) => s + x.pages, 0);
const labels = (plan) => plan.units.map((u) => u.label);
const at = (plan, rx) => plan.units.findIndex((u) => rx.test(u.label));

// ---- Wilson ----
const w = P.planPackage({ files: wilson.files, extras: [], dropIns: {} });
ok('Wilson: every delivered page placed or left out', w.accounted.size, total(wilson.files));
ok('Wilson: TDS opens the package', at(w, /TRANSFER DISCLOSURE/i), 0);
ok('Wilson: SPQ right after the TDS', at(w, /PROPERTY QUESTIONNAIRE/i), 1);
ok('Wilson: permit report is ONE unit (map split it in 4)', labels(w).filter((l) => /permit timeline/i.test(l)).length, 1);
ok('Wilson: NHD report attached, not merged', w.attachments.some((a) => /Natural Hazard Disclosure Report/.test(a.name)), true);
ok('Wilson: home warranty out of the package', labels(w).some((l) => /invoice|warranty/i.test(l)), false);
ok('Wilson: home warranty attached as a seller report', w.attachments.some((a) => a.name === 'Seller Report - Home Warranty'), true);
const hw = P.planPackage({ files: [{ n: 0, name: 'Disclosures.pdf', pages: 3, forms: [{ code: '', name: 'Home Warranty Order Confirmation', pages: [1] }, { code: 'TDS', name: 'REAL ESTATE TRANSFER DISCLOSURE STATEMENT', pages: [2, 3] }] }], extras: [], dropIns: {} });
ok('home warranty pages inside a combined file go out separately too', hw.attachments.map((a) => a.name).join(), 'Seller Report - Home Warranty');
ok('Wilson: NHD statement is in the package', at(w, /NATURAL HAZARD DISCLOSURE STATEMENT/i) > 0, true);
ok('Wilson: no form code in a buyer-facing label', labels(w).concat(w.attachments.map((a) => a.name)).some((l) => /\b(TDS|SPQ|AVID|SBSA|FHDS|DSDT|NHD|BHAA)\b/.test(l)), false);

// ---- Stillwater ----
const sx = [{ key: 'x0', name: '47. Termite Report.pdf', pages: 7 }, { key: 'x1', name: '52. Home Inspection - Previous Buyer.pdf', pages: 108 }, { key: 'x2', name: '52. Pre-Listing Home Inspection - Seller.pdf', pages: 74 }];
const dups = [{ n: 1, of: 'combined pages 89-92' }, { n: 3, of: 'combined page 31' }, { n: 5, of: 'combined pages 32-61' }, { key: 'x0', of: 'combined pages 93-98' }];
const s = P.planPackage({ files: stillwater.files, extras: sx, dropIns: { profile: { type: 'deal' }, mls: { type: 'deal' } }, flags: { duplicates: dups } });
ok('Stillwater: every delivered page placed or left out', s.accounted.size, total(stillwater.files));
ok('Stillwater: TDS then SPQ first', `${at(s, /TRANSFER DISCLOSURE/i)},${at(s, /PROPERTY QUESTIONNAIRE/i)}`, '0,1');
ok('Stillwater: DSDT left out', s.leftOut.some((l) => /DSDT/.test(l.why)), true);
ok('Stillwater: amendment goes back to Megan, not in the package', s.leftOut.some((l) => /AMENDMENT/i.test(l.what)), true);
ok('Stillwater: four duplicate files placed once', s.leftOut.filter((l) => /^duplicate of/.test(l.why)).length, 4);
ok('Stillwater: termite work order stays with its report', labels(s).some((l) => /^WORK ORDER/i.test(l)), false);
ok('Stillwater: NHD statement right before the fire-hardening disclosure', at(s, /FIRE HARDENING/i) - at(s, /NATURAL HAZARD DISCLOSURE STATEMENT/i), 1);
ok('Stillwater: both home inspections attached separately', s.attachments.filter((a) => /^Seller Report - .*Inspection/.test(a.name)).length, 2);
ok('Stillwater: restoration pages are one separate report, not two', s.attachments.filter((a) => /^Seller Report - /.test(a.name) && !/Inspection/.test(a.name)).length, 1);
ok('Stillwater: no attachment named twice', new Set(s.attachments.map((a) => a.name)).size, s.attachments.length);
ok('Stillwater: our profile and MLS skipped (listing side sent theirs)', s.leftOut.filter((l) => /^our (Property Profile|MLS)/.test(l.what)).length, 2);
ok('Stillwater: FHDA/WFA flagged as possible FX', ['FHDA', 'WFA'].every((c) => s.warnings.some((x) => x.startsWith(c))), true);
ok('Stillwater: preliminary report attached', s.attachments.some((a) => /Preliminary Title Report/.test(a.name)), true);

// ---- 4180 Sunnyslope (2026-10-23): four state booklets inside the combined PDF,
// the earthquake guide mapped as 11 chapter "documents". ALL out; the
// earthquake risk disclosure statement after them is a seller form and stays.
const sunny = require('./lib/plan-sunnyslope.json');
const y = P.planPackage({ files: sunny.files, extras: [], dropIns: {} });
ok('Sunnyslope: every page placed or left out', y.accounted.size, 141);
ok('Sunnyslope: no booklet page in the package', y.units.some((u) => u.pages && u.pages.some((p) => p >= 18 && p <= 139)), false);
ok('Sunnyslope: booklets left out as booklets', y.leftOut.filter((l) => /state booklet/.test(l.why)).map((l) => l.what.match(/p([\d-]+)/)[1]).join(), '18-139');
ok('Sunnyslope: earthquake risk disclosure stays', y.units.some((u) => /earthquake risk disclosure/i.test(u.label)), true);
ok('Sunnyslope: no "could not tell" warnings', y.warnings.some((w) => /could not tell/.test(w)), false);

// ---- 86 Dornoch (2026-10-26) ----
const dorn = require('./lib/plan-dornoch.json');
const dn = P.planPackage({ files: dorn.files, extras: [], dropIns: {}, flags: {
  firstText: { '1:54': "I found the booklet, The Homeowner's Guide to Environmental Hazards and Earthquake Safety helpful" },
  fx: [{ n: 1, pages: [26], name: 'FX - AAA' }, { n: 1, pages: [55], name: 'FX - AAA' }],
} });
const dnAt = (rx) => dn.units.findIndex((u) => rx.test(u.label));
ok('Dornoch: every page placed or left out', dn.accounted.size, dorn.files.reduce((s, f) => s + f.pages, 0));
ok('Dornoch: drawings after the SPQ overflow stay with the SPQ', dn.units.find((u) => /PROPERTY QUESTIONNAIRE/.test(u.label)).pages.join(), '8,9,10,11,12,13,14,15');
ok('Dornoch: no "(untitled)" units', dn.units.some((u) => /untitled/.test(u.label)), false);
ok('Dornoch: booklet receipt recognized from its text', dn.units.some((u) => /Booklet receipt/.test(u.label)), true);
ok('Dornoch: listing brokerage ABA with the advisories', dn.units.find((u) => /Business Arrangement/.test(u.label)).section, P.SECTION.ADVISORIES);
ok('Dornoch: FIRPTA affidavit at the end', dn.units.find((u) => /FIRPTA/.test(u.label)).section, P.SECTION.OTHER);
ok('Dornoch: unsigned AAAs stay in the package for the buyer', dn.units.filter((u) => /ADDITIONAL AGENT/.test(u.label)).length, 2);
ok('Dornoch: nothing filed FX without a confirmed signature', dn.fx.length, 0);
ok('Dornoch: and a warning says why', dn.warnings.filter((w) => /still open on your list/.test(w)).length, 2);
ok('Dornoch: DSDT out', dn.leftOut.some((l) => /DSDT/.test(l.why)), true);
ok('Dornoch: a CONFIRMED signed contract doc is still filed FX', P.planPackage({ files: dorn.files, extras: [], dropIns: {}, flags: { fx: [{ n: 1, pages: [26], name: 'FX - AAA', signed: true }] } }).fx.length, 1);

ok('Dornoch: the end section is named, never "Other documents"', dn.guide[dn.guide.length - 1].label, "Seller's Non-Foreign Status Affidavit and Supplemental Property Tax Notice");
ok('Dornoch: the BIW is always removed', `${dn.units.some((u) => /INVESTIGATION WAIVER/.test(u.label))}:${dn.leftOut.some((l) => /investigation waiver \(always removed\)/.test(l.why))}`, 'false:true');
ok('Dornoch: the BIE is always removed', `${dn.units.some((u) => /INVESTIGATION ELECTIONS/.test(u.label))}:${dn.leftOut.some((l) => /investigation elections \(always removed\)/.test(l.why))}`, 'false:true');
ok('no guide label says "other documents"', [dn, w, s].some((x) => x.guide.some((g) => /other documents/i.test(g.label))), false);

// ---- The seller's paperwork, together and out (1120 Pan Ct shape, 2026-11-04) ----
{
  const f = (n, name, pages, forms) => ({ n, name, pages, forms: forms || [{ code: '', name: name.replace(/\.pdf$/, ''), pages: Array.from({ length: pages }, (_, i) => i + 1) }] });
  const files = [
    f(0, '6 of 6 - Homeowner\'s Guide - Signature.pdf', 1, [{ code: '', name: 'Revised 09/10 Official C.A.R. Publication 09/10', pages: [1] }]),
    f(1, 'Real Estate Transfer Disclosure Statement.pdf', 3, [{ code: 'TDS', name: 'REAL ESTATE TRANSFER DISCLOSURE STATEMENT', pages: [1, 2, 3] }]),
    f(2, 'Seller Property Questionnaire.pdf', 5, [{ code: 'SPQ', name: 'SELLER PROPERTY QUESTIONNAIRE', pages: [1, 2, 3, 4, 5] }]),
    f(3, 'Replacement.pdf', 5, [{ code: '', name: 'Estimate #1', pages: [1, 2, 3, 4, 5] }]),
    f(4, 'Furnace.pdf', 6, [{ code: '', name: 'Estimate #2', pages: [1, 2, 3, 4, 5, 6] }]),
    f(5, 'Pictures.pdf', 8),
    f(6, 'Contract.pdf', 6, [{ code: '', name: 'CONTRACT FOR MOLD REMEDIATION', pages: [1, 2, 3, 4, 5, 6] }]),
    f(7, 'Statewide Buyer and Seller Advisory.pdf', 15, [{ code: 'SBSA', name: 'STATEWIDE BUYER AND SELLER ADVISORY', pages: Array.from({ length: 15 }, (_, i) => i + 1) }]),
  ];
  const extras = [{ key: 'x0', name: 'Invoice - Furnace.pdf', pages: 1 }, { key: 'x1', name: 'Roof Repair Report.pdf', pages: 30 }];
  const pan = P.planPackage({ files, extras, dropIns: {} });
  const att = pan.attachments.map((a) => a.name);
  ok('pan: a long report (30 pages, now counted) is its own file', att.includes('Seller Report - Roof Report'), true);
  ok('pan: 26 pages of estimates, photos and a contract go as one file', att.includes('Seller Report - Seller-Provided Documents'), true);
  const paper = pan.attachments.find((a) => a.name === 'Seller Report - Seller-Provided Documents');
  ok('pan: in package order, every piece', paper && paper.parts.length, 5);
  ok('pan: none of it left in the package', pan.units.some((u) => u.section === P.SECTION.REPORTS), false);
  ok('pan: the booklet receipt stays (the buyer signs it)', pan.units.some((u) => u.kind === 'CIA' && /6 of 6/.test(u.label)), true);
  ok('pan: the package is the seller forms and advisories', pan.units.map((u) => u.pages ? u.pages.length : 0).reduce((a, b) => a + b, 0), 24);
  const small = P.planPackage({ files: files.slice(0, 4).concat(files[7]), extras: [{ key: 'x0', name: 'Invoice - Furnace.pdf', pages: 1 }], dropIns: {} });
  ok('pan: 6 pages of paperwork stay in the package as before', small.attachments.length, 0);
}

// ---- The order (Megan, 2026-11-05): TDS, SPQ (+ seller's addenda), PSD, EQ statement, Solar, SWPI, WBSA,
// NHD statement, FHDS, SFLS, profile, MLS, LPD, WHSD, WCMD, then the AVIDs, then the rest ----
{
  const f = (n, name, code, pages) => ({ n, name, pages: pages.length, forms: [{ code, name, pages }] });
  const files = [
    f(0, 'WCMD.pdf', 'WCMD', [1]),
    f(1, 'Receipt.pdf', '', [1]),
    f(2, 'AVID.pdf', 'AVID', [1, 2, 3]),
    f(3, 'SBSA.pdf', 'SBSA', Array.from({ length: 15 }, (_, i) => i + 1)),
    f(4, 'FHDS.pdf', 'FHDS', [1, 2]),
    f(5, 'SPQ.pdf', 'SPQ', [1, 2, 3, 4, 5]),
    f(6, 'SFLS.pdf', 'SFLS', [1]),
    f(7, 'EQ.pdf', 'EQ', [1]),
    f(8, 'NHD.pdf', '', [1]),
    f(9, 'TDS.pdf', 'TDS', [1, 2, 3]),
    f(10, 'Supp.pdf', '', [1, 2]),
    f(11, 'PSD.pdf', 'PSD', [1]),
    f(12, 'SOLAR.pdf', 'SOLAR', [1, 2]),
    f(13, 'SWPI.pdf', 'SWPI', [1]),
    f(14, 'LPD.pdf', 'LPD', [1, 2]),
  ];
  files[1].forms = [{ code: '', name: 'Receipt for Links to Booklets', pages: [1] }];
  files[8].forms = [{ code: '', name: 'Natural Hazard Disclosure Statement', pages: [1] }];
  files[10].forms = [{ code: '', name: 'SELLER SUPPLEMENTAL DISCLOSURE ADDENDUM NO. 1', pages: [1, 2] }];
  const lu = P.planPackage({ files, extras: [], dropIns: {} });
  const order = lu.units.map((u) => (u.kind === 'AVID' ? 'AVID' : u.code || (/supplemental/i.test(u.label) ? 'SUPP' : /natural hazard/i.test(u.label) ? 'NHD' : /booklet/i.test(u.label) ? 'RECEIPT' : u.label)));
  // LPD and WCMD follow the AVIDs (Megan, 2026-12-01, 747 Robinson St).
  ok('her order, front to the AVID', order.slice(0, order.indexOf('AVID') + 1).join(' '), 'TDS SPQ SUPP PSD EQ SOLAR SWPI NHD FHDS SFLS AVID');
  ok('LPD and WCMD after the AVID', order.indexOf('LPD') > order.indexOf('AVID') && order.indexOf('WCMD') > order.indexOf('AVID'), true);
  ok('the booklet receipt and advisories after the AVID', order.indexOf('RECEIPT') > order.indexOf('AVID') && order.indexOf('SBSA') > order.indexOf('AVID'), true);
  ok('the guide: seller disclosures, then the AVID on its own', lu.guide[0].label === 'Seller Disclosures' && /Visual Inspection/.test(lu.guide[1].label), true);
}

// 2238 W 28th St (2026-11-24): a "duplicate" of a state booklet page is never left out.
{
  const files = [
    { n: 3, name: '26 - EQ Hazard Report - need Buyer.pdf', pages: 1, forms: [{ name: 'Residential Earthquake Risk Disclosure Statement', code: '', pages: [1] }] },
    { n: 21, name: 'Hazard Booklets - For Reference ONLY.pdf', pages: 122, forms: [{ name: "Homeowner's Guide to Earthquake Safety", code: '', pages: Array.from({ length: 122 }, (_, i) => i + 1) }] },
  ];
  const plan = P.planPackage({ files, extras: [], flags: { duplicates: [{ n: 3, of: 'Hazard Booklets - For Reference ONLY.pdf page 97', ofN: 21, pages: [97] }] } });
  ok('a booklet copy never removes the signed form', !plan.leftOut.some((l) => /EQ Hazard/.test(l.what) && /duplicate/.test(l.why)), true);
}

// 747 Robinson St (2026-12-01): one combined PDF with the NHD report and the
// prelim after the forms. Each report goes as its own attachment; the NHD
// statement and the two advisories stay in the package.
{
  const forms = [
    ['TDS', 'TDS', [1, 2, 3]], ['', 'BUYER PRELIMINARY TITLE REPORT ("PTR") ADVISORY', [4]],
    ['', 'Seller or Tenant Acknowledgment of Obligation to Secure and Protect Personal Belongings', [5]],
    ['', 'FLOOD, FIRE & TAX UPFRONT', [6]], ['', 'NATURAL HAZARD DISCLOSURE STATEMENT', [7]], ['', 'NATURAL HAZARD DISCLOSURE REPORT SUMMARY', [8]],
    ['', 'EXPLANATIONS AND NOTICES', [9, 10]], ['', 'MELLO-ROOS COMMUNITY FACILITIES DISTRICT(S)', [11]], ['', 'ENVIRONMENTAL REPORT', [12, 13]], ['', 'TERMS AND CONDITIONS', [14]],
    ['', 'SCHEDULE "A"', [15]], ['', 'EXHIBIT "A"', [16]], ['', 'SCHEDULE "B"', [17, 18]], ['', 'INFORMATIONAL NOTES', [19]],
    ['', 'SEWER LINE VIDEO INSPECTION CO. INC.', [20]], ['', 'SEWER LINE', [21]],
  ].map(([code, name, pages]) => ({ code, name, pages }));
  const plan = P.planPackage({ address: '747 Robinson St, Los Angeles, CA 90026', files: [{ n: 1, name: 'Seller Disclosures.pdf', pages: 21, forms }], extras: [], dropIns: null, flags: {} });
  const att = (n) => plan.attachments.find((a) => a.name === n);
  ok('the NHD report inside a combined file is attached separately', JSON.stringify(att('Natural Hazard Disclosure Report')?.src?.pages), '[6,7,8,9,10,11,12,13,14]');
  ok('the prelim inside a combined file is attached separately', JSON.stringify(att('Preliminary Title Report')?.src?.pages), '[15,16,17,18,19]');
  ok('the NHD statement stays in the package', plan.units.some((u) => u.section != null && /NATURAL HAZARD DISCLOSURE STATEMENT/.test(u.label)), true);
  ok('an advisory naming a report is an advisory', plan.units.find((u) => /PTR/.test(u.label))?.section, P.SECTION.ADVISORIES);
  ok('the belongings acknowledgment is an advisory', plan.units.find((u) => /Personal Belongings/.test(u.label))?.section, P.SECTION.ADVISORIES);
  ok('the sewer report is one seller report', plan.warnings.some((w) => /SEWER LINE/.test(w)), false);
}

// 747 Robinson St p83 (2026-12-01): myNHD's "Notice of Database Disclosure"
// is a page of the NHD report, known by the vendor's header, not a seller form.
{
  const forms = [['TDS', 'TDS', [1, 2, 3]], ['', 'NOTICE OF DATABASE DISCLOSURE', [4]], ['', 'CONTAMINATED WATER ADVISORY', [5]], ['', 'RESIDENTIAL CENTRAL AIR CONDITIONERS', [6]]].map(([code, name, pages]) => ({ code, name, pages }));
  const header = 'myNHD Report Date: 10/7/2026 Report Number: 89669-115 Subject Property: 747 ROBINSON ST';
  const plan = P.planPackage({ address: '747 Robinson St, Los Angeles, CA 90026', files: [{ n: 1, name: 'Seller Disclosures.pdf', pages: 6, forms }], extras: [], dropIns: null, flags: { firstText: { '1:4': header, '1:5': header, '1:6': header } } });
  ok("the vendor's header puts a page in the NHD report", JSON.stringify(plan.attachments.find((a) => a.name === 'Natural Hazard Disclosure Report')?.src?.pages), '[4,5,6]');
  ok('the database notice is not in the package', plan.units.some((u) => u.section != null && /DATABASE/.test(u.label)), false);
}

// The city's report (9A) is its own attachment, never in the disclosures (Edelyn, 4050 Hayvenhurst, 2026-12-01).
{
  ok('a 9A file is attached apart', (P.classifyFile({ name: '9A Report.pdf', pages: 6, forms: [] }) || {}).attach, 'City Report');
  ok('a file opening with the LA report is attached apart', (P.classifyFile({ name: 'scan.pdf', pages: 6, forms: [{ name: 'Report of Residential Property Records' }] }) || {}).attach, 'City Report');
  ok('SPQ 9A is not the city report', P.classifyFile({ name: 'SPQ 9A: Are you aware of flooding', pages: 2, forms: [] }), null);
  const plan = P.planPackage({
    address: '4050 Hayvenhurst Dr, Encino, CA 91436',
    files: [{ n: 1, name: 'Disclosures.pdf', pages: 12, forms: [{ name: 'Real Estate Transfer Disclosure Statement', code: 'TDS', pages: [1, 2, 3] }, { name: 'Report of Residential Property Records', code: '', pages: [4, 5] }, { name: 'Seller Property Questionnaire', code: 'SPQ', pages: [6, 7, 8, 9, 10, 11, 12] }] }],
    extras: [],
    dropIns: {},
  });
  ok('the 9A inside the disclosures PDF leaves the package', plan.units.some((u) => u.section != null && /Residential Property Records/.test(u.label || '')), false);
  ok('...and goes out as "City Report"', plan.attachments.some((a) => a.name === 'City Report' && a.src.pages && a.src.pages.join() === '4,5'), true);
}

// 231 S Orchard Dr (Edelyn, 2026-12-02): the SFLS keeps its attached pages, and Burbank's retrofit disclosure is in the package.
{
  const plan = P.planPackage({
    address: '231 S Orchard Dr, Burbank, CA 91506',
    files: [
      { n: 0, name: 'SellerDisclosures_Orchard.pdf', pages: 8, forms: [{ name: 'REAL ESTATE TRANSFER DISCLOSURE STATEMENT', code: 'TDS', pages: [1, 2, 3] }, { name: 'SQUARE FOOTAGE AND LOT SIZE DISCLOSURE', code: 'SFLS', pages: [4, 5, 6, 7, 8] }] },
      { n: 1, name: 'OrchardRetrofit.pdf', pages: 3, forms: [{ name: '', code: '', pages: [1] }, { name: 'RETROFIT UPON RESALE CERTIFICATE OF COMPLIANCE', code: '', pages: [2] }, { name: 'Summary of the City of Burbank Retrofit Upon Resale Ordinance', code: '', pages: [3] }] },
    ],
    extras: [],
    dropIns: {},
  });
  const sfls = plan.units.find((u) => u.kind === 'SFLS');
  ok('the SFLS keeps its 4 attached pages', sfls && sfls.pages.join(), '4,5,6,7,8');
  ok('the retrofit disclosure is in the package, not a seller report', plan.units.filter((u) => u.section != null && u.src && u.src.n === 1).every((u) => u.kind === 'CITY_DISCLOSURE') && plan.units.some((u) => u.src && u.src.n === 1), true);
  ok('no seller report made of them', plan.attachments.some((a) => /Seller Report/.test(a.name)), false);
}

// AN NHD REPORT FROM A VENDOR WE HAVE NEVER SEEN (2026-12-18): unknown section
// titles, any length, inside a combined file or a file of its own. Identify's
// page span decides, not a list of titles.
for (const [start, len] of [[4, 48], [4, 92], [1, 92]]) {
  const run = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const last = start + len - 1;
  const forms = start > 1 ? [{ name: 'REAL ESTATE TRANSFER DISCLOSURE STATEMENT', code: 'TDS', pages: run(1, start - 1) }] : [];
  for (let p = start; p <= last; p += 10) forms.push({ name: `Vendor Section ${p}`, code: '', pages: run(p, Math.min(p + 9, last)) });
  const plan = P.planPackage({
    files: [{ n: 0, name: 'combined.pdf', pages: last, forms }], extras: [], dropIns: {},
    identified: { 0: [{ code: 'NHD', name: 'Natural Hazard Disclosure Report', signed: '', seller: '', pages: `${start}-${last}` }] },
  });
  const nhd = plan.attachments.find((a) => a.name === 'Natural Hazard Disclosure Report');
  ok(`unknown NHD vendor, ${len} pages from p${start}: all attached separately`, nhd && nhd.src.pages.length, len);
  ok(`unknown NHD vendor, ${len} pages from p${start}: none in the package`, plan.units.some((u) => u.pages && u.pages.some((p) => p >= start)), false);
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall package-plan checks pass');
process.exit(failed ? 1 : 0);
