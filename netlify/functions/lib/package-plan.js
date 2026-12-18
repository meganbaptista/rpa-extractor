// netlify/functions/lib/package-plan.js
//
// THE BUYER PACKAGE PLANNER (stage 1 of the automatic buyer package). Pure: no
// I/O, no AI. Given what the intake job identified in a delivery (the map
// step: per file, forms with a C.A.R. code or a title, and their pages), it
// decides where every page goes: a package section in Megan's order, a
// separate attachment, or LEFT OUT with a written reason. Every delivered page
// is accounted for exactly once; anything it cannot place with confidence is
// placed conservatively (with the seller's documents) AND listed as a warning
// for Megan, never guessed and never dropped ("I just never want to leave a
// random document out and get in trouble", 2026-10-23).
//
// The rules are the buyer-package RULEBOOK (her rules, 2026-10-21..23):
//   - nothing the listing side sent is removed except: DSDT, the full NHD
//     report / prelim / vendor wildfire report (separate attachments), the
//     state booklets 1-4 of 6 (never in; the email links them), the NHD
//     invoice (never), and long seller reports (separate "Seller Report - ...")
//   - order: TDS (+overflow) / SPQ (+overflow) -> reports and documents from
//     the seller -> NHD statement right before the FHDS -> additional forms ->
//     AVIDs (listing agent's, then ours) -> advisories (listing brokerage's
//     own forms first, then C.A.R.) -> our brokerage's pages -> other /
//     contract items at the end
//   - never two copies of the same form
//
// The map's spans are not always right (100 Example Ave: a 1-page text
// overflow addendum was mapped as 7 pages, swallowing part of a report). Known
// C.A.R. forms are capped at their real length; the rest becomes an
// unidentified block (placed with the seller's documents, warned).

// ---------------------------------------------------------------------------
// What a form IS, from its code or title.

/*
  THE ORDER (Megan, 2026-11-05: "it should be seller
  disclosures, then AVID, then supplemental disclosures, advisories and broker
  disclosures"; the WCMD and the booklet receipt had come before the AVID):
  the AVIDs follow the seller's TDS/SPQ directly, ahead of the seller's
  documents and the other forms.
*/
const SECTION = {
  SELLER: 1,       // TDS, SPQ and their overflow / addenda
  AVIDS: 2,
  REPORTS: 3,      // reports and documents from the seller
  FORMS: 4,        // NHD statement, FHDS, SFLS, PSD, LPD, WCMD, WHSD ...
  ADVISORIES: 5,   // listing brokerage's own forms first, then C.A.R.
  OURS: 6,         // our brokerage's pages (drop-ins)
  OTHER: 7,        // contract / escrow items and anything else, at the end
};

// Real lengths of single-page C.A.R. forms the map tends to over-extend.
const KNOWN_LEN = { TOA: 1, ADM: 1, APD: 1, WCMD: 1, WHSD: 1, SFLS: 1, PSD: 1, SPT: 1, WFA: 1, AEA: 1, AC: 1, AAA: 1 };

const ADDITIONAL_FORM_CODES = new Set(['FHDS', 'SFLS', 'PSD', 'LPD', 'WCMD', 'WHSD', 'TA', 'SOLAR', 'WBSA', 'RCSD', 'RCSD-S', 'ESD', 'SPRP', 'EQ', 'SWPI']);
const ADVISORY_CODES = new Set(['MCA', 'SBSA', 'WFDA', 'BHAA', 'DIA', 'FHDA', 'WFA', 'AC', 'AAA', 'PVOH', 'RPOA', 'SVRA', 'ABA', 'BIA', 'HOA', 'DBD']);
// AS = the seller's FIRPTA affidavit of non-foreign status (100 Example Ave: it sat
// with the advisories); escrow items go at the end, pointed out.
const CONTRACT_CODES = new Set(['RFR', 'BIE', 'BIW', 'SPT', 'BUO', 'SXA', 'FIRPTA', 'QS', 'AS', 'CR', 'NBP', 'ADM']);

const RX = {
  nhdStatement: /natural hazard disclosure (?:\(\W*nhd\W*\) )?statement/i,
  nhdInvoice: /\binvoice\b/i,
  homeWarranty: /home\s*warranty/i,
  booklet: /\b[1-4]\s*(?:_|-|\s)?of\s*(?:_|-|\s)?6\b|residential environmental hazards|protect your family from\b|home energy rating|homeowner'?s guide\b/i,
  bookletReceipt: /i found the booklet|acknowledg\w* of receipt|consumer information (?:booklets|acknowledg)|receipt for (?:links to )?booklets|6\s*of\s*6|booklet.*(?:receipt|signature)/i,
  eqDisclosure: /residential earthquake risk disclosure/i,
  prelim: /prelim(?:inary)?\b.*\b(?:title|report)|clta preliminary|\bptr\b/i,
  wildfireReport: /wildfire (?:risk |disclosure )?report|fire risk report/i,
  /*
    A CITY'S OWN RESALE DISCLOSURE: Burbank's Retrofit Upon Resale certificate
    and ordinance summary (Edelyn, 2026-12-02: "Burbank disc
    added to seller reports"). In the package with the local forms, never a
    seller report. (A 9A city report is still its own attachment: cityReport.)
  */
  cityDisclosure: /retrofit|upon resale|resale (?:ordinance|certificate|inspection program)|point[- ]of[- ]sale (?:ordinance|certificate|requirements)/i,
  /*
    THE CITY'S OWN REPORT: LA's 9A ("Report of Residential Property Records"),
    a city's resale / pre-sale report or certificate. Its own attachment,
    never inside the disclosures (Edelyn, 4050 Hayvenhurst, 2026-12-01: "9A to
    be removed on the disclosures package").
  */
  cityReport: /\b9a\b(?!\s*[:.]?\s*(?:are you|is the|has|have))|report of residential (?:property|building) records|residential property report|residential (?:resale|building) (?:report|record)|pre-?sale (?:inspection )?report|city report|presale report|certificate of (?:compliance|occupancy)\b.*\bcity\b|ladbs/i,
  homeInspection: /home inspection|property inspection report|pre-?listing inspection|general inspection/i,
  // Old city permit pages carry no word "permit" (100 Example St): "Application for the Erection of Frame Buildings", "For Department Use Only".
  report: /\binvoice\b|change\s+order|audit\s+trail|application for the erection|for department use only|\bsewer\b|report|inspection|estimate|proposal|letter|permit|termite|wood destroying|work order|improvement|photo|remediation|mitigation|restoration|warranty|invoice\/order|association disclosure|hoa|certificate|clearance/i,
  listingBrokerage: /affiliated business|business arrangement disclosure|hold harmless|mold disclosure|local area disclosure|brokerage|realty|real estate|sotheby|compass|coldwell|keller|truline|carolwood|seven gables/i,
  mlsOrProfile: /property details|property profile|\bmls\b|listing (?:report|detail)|vendor enhanced/i,
  /*
  A REPORT'S OWN SECTIONS, INSIDE A COMBINED FILE (100 Example St,
    2026-12-01: one 128-page PDF carried the NHD report and the prelim after
    the forms, and both went out with the seller's paperwork). Strong titles
    start a run; weak ones only join a run they touch.
  */
  nhdSection: /^\s*report snapshot\s*$|^\s*california natural hazard disclosures\s*$|flood,? fire (?:&|and) tax|natural hazard disclosure report summary|explanations and notices|city\/county hazard disclosure|mello-?roos|1915 bond act|breakdown of the .*property tax|supplemental property tax|naturally occurring asbestos|2013 energy efficiency/i,
  nhdWeak: /environmental report|notice of database disclosure|mold addendum|terms (?:and|&) conditions|^\s*(?:table of contents|additional disclosures|tax information|notices (?:and|&) advisories|environmental disclosures)\s*$/i,
  // The vendor's own header on every page of its report (100 Example St p83:
  // myNHD's "Notice of Database Disclosure" read as a seller's form).
  nhdVendorPage: /mynhd|clearnhd|disclosure source|first american natural hazard|jcp-?lgs|snapnhd|property i\.?d\.?\s+natural hazard|report number:?[\s\S]{0,80}subject property/i,
  prelimSection: /^\s*schedule\s*"?[ab]"?\b|list of printed exceptions|informational notes|preliminary (?:title )?report\b(?!.*advisory)/i,
  prelimWeak: /^\s*exhibit\s*"?a"?\b|^\s*notes?\s*$|^\s*notice\s*$|what does .*title company|^\s*facts\b/i,
};

/** One "unit" = a run of pages in one file that is one form or document. */
function classify(unit) {
  const code = String(unit.code || '').toUpperCase();
  const name = String(unit.name || '');
  const pages = unit.pages.length;
  if (code === 'DSDT') return { leave: 'DSDT (always removed)' };
  // Megan, 2026-10-26: "ALWAYS remove the BIW from the package. I hate when
  // agents send us that." ... "and also buyer inspection elections, so BIE AND
  // BIW both to be removed, always".
  if (code === 'BIW' || /buyer.?s? investigation waiver/i.test(name)) return { leave: 'buyer investigation waiver (always removed)' };
  if (code === 'BIE' || /buyer.?s? investigation elections?/i.test(name)) return { leave: 'buyer investigation elections (always removed)' };
  // Counter offers are contract items: never in the package (3345 Rubio).
  if (/^(SCO|SMCO|BCO|MCO|BCOU|SCOU)$/.test(code) || /\bcounter\s*offer\b/i.test(name)) return { leave: 'counter offer: a contract item, yours to handle (not in the package)', warn: true };
  if (code === 'TDS' || code === 'MHTDS') return { section: SECTION.SELLER, order: 0, kind: 'TDS' };
  // The seller's own written disclosures ("Disclosures regarding 3345 Rubio
  // Crest Drive, Altadena (revised 10-26)") belong with the TDS and SPQ.
  if (!code && /^\s*(?:seller'?s?\s+)?(?:additional\s+)?disclosures?\s+(?:regarding|for|re:?)\b/i.test(name)) return { section: SECTION.SELLER, order: 2, kind: 'SELLER_WRITTEN' };
  // A seller's (or builder's) own disclosure addendum, untitled on its pages and named by identify (2026-12-03): with the TDS and SPQ.
  if (!code && /\bdisclosure\s+addendum\b/i.test(name)) return { section: SECTION.SELLER, order: 2, kind: 'SELLER_WRITTEN' };
  // The listing side's own property printout ("PROPERTY TAX RECORDS", 3345
  // Rubio) is their property profile: it sits with the SFLS, ours is not added.
  if (!code && /^\s*property\s+tax\s+records?\b/i.test(name)) return { section: SECTION.FORMS, kind: 'LISTING_PROFILE' };
  if (code === 'SPQ' || code === 'CSPQ' || code === 'VLQ') return { section: SECTION.SELLER, order: 1, kind: 'SPQ' };
  if (code === 'TOA' || code === 'ADM' || code === 'APD') return { kind: 'ADDENDUM' };   // follows the form before it
  if (code === 'AVID') return { section: SECTION.AVIDS, kind: 'AVID' };
  if (RX.nhdStatement.test(name) && pages <= 3) return { section: SECTION.FORMS, kind: 'NHD_STATEMENT' };
  if (RX.booklet.test(name) && pages > 3) return { leave: 'state booklet (never in; the email links the booklets)' };
  if (code === 'AEA') return { leave: 'amendment of existing agreement terms: a contract item for the buyers to accept, back to Megan', warn: true };
  if (ADDITIONAL_FORM_CODES.has(code) || RX.eqDisclosure.test(name) || RX.bookletReceipt.test(name)) return { section: SECTION.FORMS, kind: code || 'FORM' };
  if (CONTRACT_CODES.has(code)) return { section: SECTION.OTHER, kind: code };
  // Contract documents from the purchase-agreement audit come back signed with
  // the disclosures (on one deal: FHDA, WFA, the brokerage ABA, MCA).
  // Only a signature check can say they are fully executed: kept, and flagged.
  if (code === 'FHDA' || code === 'WFA') return { section: SECTION.ADVISORIES, order: 1, kind: code, warn: `${code} is a purchase-agreement document: if it came back fully signed, file it as "FX - ${code}" and take it out of the package` };
  if (ADVISORY_CODES.has(code)) return { section: SECTION.ADVISORIES, order: 1, kind: code };
  // A brokerage's own square footage form ("SQUARE FOOTAGE, LOT SIZE AND
  // BEDROOM/BATH COUNT ADVISORY AND DISCLOSURE", 100 Example Ave) is the SFLS.
  if (!code && /square\s+footage/i.test(name)) return { section: SECTION.FORMS, kind: 'SFLS' };
  if (RX.mlsOrProfile.test(name)) return { kind: 'MLS_PROFILE' };   // follows the SFLS it backs up
  if (!code && RX.listingBrokerage.test(name) && !RX.report.test(name)) return { section: SECTION.ADVISORIES, order: 0, kind: 'LISTING_BROKERAGE' };
  // An advisory that names a report is still an advisory (
  // 2026-12-01: "BUYER PRELIMINARY TITLE REPORT (PTR) ADVISORY" went out with
  // the seller's paperwork), and so is the C.A.R. acknowledgment that the
  // seller or tenant secures their belongings.
  if (!code && (/\badvisory\b/i.test(name) || /acknowledg\w*\s+of\s+obligation|secure and protect personal belongings/i.test(name)) && !RX.homeInspection.test(name)) return { section: SECTION.ADVISORIES, order: 1, kind: 'ADVISORY' };
  if (!code && RX.cityDisclosure.test(name)) return { section: SECTION.FORMS, kind: 'CITY_DISCLOSURE' };
  if (!code && RX.report.test(name)) return { section: SECTION.REPORTS, kind: 'REPORT' };
  // A form with no C.A.R. code still says what it is: an
  // "... Advisory" goes with the advisories, a "... Disclosure (Notice)" with
  // the additional forms, never the seller's documents.
  if (!code && /\badvisory\b/i.test(name)) return { section: SECTION.ADVISORIES, order: 1, kind: 'ADVISORY' };
  if (!code && (/\bdisclosures?(?:\s+(?:notice|statement))?\s*$/i.test(name.trim()) || /\bdisclosure\s+notice\b/i.test(name))) return { section: SECTION.FORMS, kind: 'FORM' };
  if (code) return { section: SECTION.ADVISORIES, order: 1, kind: code, warn: `C.A.R. form ${code} placed with the advisories: check the spot` };
  return { section: SECTION.REPORTS, kind: 'UNKNOWN', warn: true };
}

/** Whole files that are themselves a report to attach, leave out, or plan. */
/*
  THE EXECUTED CONTRACT, SENT WITH THE DISCLOSURES (Megan, 2026-12-03: the
  listing side sent the fully executed RPA package beside the disclosures, and
  its RPA, counters, addenda, advisories, both CNC-PAs and the builder's solar
  disclosure all went into the buyer package). A file that holds the purchase
  agreement and none of the seller's disclosure forms is the contract: none of
  it goes in. A combined file (contract AND disclosures) is still planned form
  by form, with the contract items from the compliance list.
*/
const SELLER_DISCLOSURE_CODES = new Set(['TDS', 'MHTDS', 'SPQ', 'CSPQ', 'VLQ', 'ESD', 'AVID', 'FHDS']);
const isPurchaseAgreement = (f) => /^(RPA|RIPA|NCPA|VLPA|MHPA|CPA|RPA-CA)$/i.test(String((f && f.code) || '').trim())
  || /residential purchase agreement|purchase agreement and joint escrow instructions/i.test(String((f && f.name) || ''));
function isExecutedContractFile(file) {
  const forms = file.forms || [];
  return forms.some(isPurchaseAgreement) && !forms.some((f) => SELLER_DISCLOSURE_CODES.has(String(f.code || '').trim().toUpperCase()));
}

function classifyFile(file) {
  const name = String(file.name || '');
  const first = ((file.forms || [])[0] || {}).name || '';
  if (isExecutedContractFile(file)) return { leave: 'the executed purchase contract (the purchase agreement with its counters, addenda and advisories): yours to file, never in the buyer package' };
  if (RX.nhdInvoice.test(name) && /nhd|natural hazard|disclosure source|mynhd|priority/i.test(name)) return { leave: 'NHD invoice (always left out)' };
  if (RX.prelim.test(name) || RX.prelim.test(first)) return { attach: 'Preliminary Title Report' };
  // A home warranty the seller ordered (an order confirmation):
  // never in the package, saved and attached as a seller report (Megan 10/23).
  if (RX.homeWarranty.test(name) || RX.homeWarranty.test(first)) return { attach: 'Seller Report - Home Warranty' };
  // By its first page's title too (901 Malcolm, 2026-11-30: a 12-page "Wildfire
  // Disclosure Report" under a plain file name stayed in the package). Longer
  // than 3 pages, so the 2-page C.A.R. wildfire advisory can never match.
  if (RX.wildfireReport.test(name) || (RX.wildfireReport.test(first) && (file.pages || 0) > 3)) return { attach: 'Wildfire Report' };
  // The city's report (9A) as a file of its own: attached apart, never in the package.
  if (RX.cityReport.test(name) || RX.cityReport.test(first)) return { attach: 'City Report' };
  // By its first page's title too: "3345RubioC_PIDReport_4197582.pdf" opens
  // with "Residential NHD Report with Environmental Hazards & Forms".
  //...and by the vendor (2026-10-28: "..._FANHD.pdf", First
  // American, whose first page is "Residential Resale Disclosure").
  // ...and Property ID's MAX product (2026-12-11: file "<street>_PIDMAXReport_<n>.pdf",
  // first page "RESIDENTIAL NHD"; it matched neither, so its 92 pages were
  // planned section by section and the report went into the package in pieces).
  const NHD_VENDOR = /\bnhd\b|natural hazard|fanhd|mynhd|snapnhd|clearnhd|disclosure\s*source|\bjcp\b|property\s*id|pid(?:max)?_?report/i;
  const NHD_FIRST = /\bnhd\b.*report|natural hazard.*report|residential resale disclosure|property disclosure summary|^\s*(?:max\s+)?(?:residential|commercial)\s+nhd\b/i;
  if ((NHD_VENDOR.test(name) || NHD_FIRST.test(first)) && file.pages > 5) return { attach: 'Natural Hazard Disclosure Report', nhdReport: true };
  if (RX.booklet.test(name) && file.pages > 3) return { leave: 'state booklet (never in; the email links the booklets)' };
  return null;
}

// ---------------------------------------------------------------------------

/**
 * input = {
 *   address,
 *   files:  [{ n, name, pages, forms: [{ name, code, pages: [1-based] }] }]   (audited docs, map step)
 *   extras: [{ key, name, pages? }]            (kept but not audited: reports by name)
 *   dropIns: { profile, mls, ourAvid, ourBrokerage: [{ label, src, pages }], forms: [{ code, label, src, pages }] }
 *            (lib/package-dropins.js; null when absent)
 *   flags:  { wrongProperty: [{ n, why }] }    (from the assembler's text checks)
 *   longReportPages: 20                        (a seller report longer than this is attached separately)
 * }
 * Returns { units, attachments, leftOut, warnings, guide, accounted }.
 */
function planPackage(input) {
  const out = { units: [], attachments: [], leftOut: [], warnings: [] };
  const longPages = input.longReportPages || 20;
  // Wrong-property files, extras, or pages inside a file (:
  // the NHD report AND the NHD statement inside the combined PDF were for 5722).
  const wrongAll = (input.flags || {}).wrongProperty || [];
  const wrong = new Map(wrongAll.filter((w) => w.n != null && !w.pages).map((w) => [w.n, w.why]));
  const wrongExtras = new Map(wrongAll.filter((w) => w.key != null).map((w) => [w.key, w.why]));
  const wrongPages = new Map();
  const goodPages = new Set();
  for (const w of wrongAll.filter((x) => x.n != null && x.pages)) {
    for (const p of w.pages) wrongPages.set(`${w.n}:${p}`, w.why);
    for (const p of w.good || []) goodPages.add(`${w.n}:${p}`);
  }
  // Whole files (or extras) that repeat pages already in another delivered file
  // (on one deal: four separate attachments were copies of pages inside
  // the combined PDF). Found by the assembler's text comparison; placed once.
  /*
  NEVER A DUPLICATE OF A STATE BOOKLET (2026-11-24): the
    booklets are never in the package, and the earthquake booklet prints a
    blank copy of the Residential Earthquake Risk Disclosure Statement, so the
    seller's signed one was "already in the package once" and the buyer never
    got it. A copy counts only when what it copies is itself a form we send.
  */
  const bookletPage = (n, pages) => {
    const f = (input.files || []).find((x) => x.n === n);
    if (!f) return false;
    if (/booklet|for reference only/i.test(f.name || '') || RX.booklet.test(f.name || '')) return true;
    return (pages || []).some((p) => (f.forms || []).some((fm) => (fm.pages || []).includes(p) && !fm.code && RX.booklet.test(fm.name || '')));
  };
  /*
    TWO DIFFERENT FORMS ARE NEVER COPIES (901 Malcolm, 2026-11-30: the MCA was
    left out as a "duplicate" of the SBSA on the strength of a shared office
    footer). When the audit named both files and no form code is shared, the
    text match is wrong, whatever it scored.
  */
  const codesOf = (n) => new Set(((input.files || []).find((f) => f.n === n)?.forms || []).map((fm) => String(fm.code || '').trim().toUpperCase()).filter(Boolean));
  const differentForms = (n, ofN) => {
    if (ofN == null) return false;
    const a = codesOf(n); const b = codesOf(ofN);
    return a.size > 0 && b.size > 0 && ![...a].some((c) => b.has(c));
  };
  const dupFiles = new Map(((input.flags || {}).duplicates || []).filter((x) => x.n != null && !bookletPage(x.ofN, x.pages) && !differentForms(x.n, x.ofN)).map((x) => [x.n, x.of]));
  const dupExtras = new Map(((input.flags || {}).duplicates || []).filter((x) => x.key != null).map((x) => [x.key, x.of]));
  const dupList = (input.flags || {}).duplicates || [];
  // Pages that are only signature lines (a past deal p100: the termite work
  // order's "X____ BUYER" lines, mapped onto the next document): they stay with
  // the document before them.
  const tails = new Set(((input.flags || {}).tails || []).map((t) => `${t.n}:${t.page}`));
  // Purchase-agreement documents the contract audit was waiting on, found in the
  // delivery (on one deal: FHDA, WFA, our brokerage's ABA, MCA, all fully signed):
  // filed as "FX - <name>" at the top of the deal folder, never in the package.
  const fxPages = new Map();
  // ONLY when confirmed fully signed (signed: true). A past deal (2026-10-26):
  // both AAAs were open contract items but still waiting on OUR buyer's
  // signature, and filing them FX would have kept them from the buyer. Not
  // confirmed = kept in the package for signature, with a warning.
  const fxOpen = new Map();
  for (const f of (input.flags || {}).fx || []) {
    for (const p of f.pages) (f.signed === true ? fxPages : fxOpen).set(`${f.n}:${p}`, f.name);
  }
  // First words of untitled pages (the assembler's text read): a page the map
  // could not title can still say what it is (a past deal p54: "I found the
  // booklet, The Homeowner's Guide ..." = the booklet receipt).
  const firstText = (input.flags || {}).firstText || {};
  out.fx = [];
  const seenCodes = new Set();
  const blankStatementPages = new Set();   // `${n}:${page}`: an NHD signature page identify read as unsigned
  let nhdStatementPlaced = false;
  let nhdReport = null;

  const accounted = new Map();   // `${n}:${page}` -> where
  const account = (n, pages, where) => { for (const p of pages) accounted.set(`${n}:${p}`, where); };

  for (const file of input.files || []) {
    if (wrong.has(file.n)) {
      out.leftOut.push({ what: file.name, why: `wrong property: ${wrong.get(file.n)}` });
      out.warnings.push(`${file.name}: ${wrong.get(file.n)}; left out and flagged`);
      account(file.n, range(file.pages), 'left out (wrong property)');
      continue;
    }
    if (dupFiles.has(file.n)) {
      out.leftOut.push({ what: file.name, why: `duplicate of ${dupFiles.get(file.n)} (already in the package once)` });
      account(file.n, range(file.pages), 'left out (duplicate)');
      continue;
    }
    const fc = classifyFile(file);
    if (fc && fc.leave) { out.leftOut.push({ what: file.name, why: fc.leave }); account(file.n, range(file.pages), 'left out'); continue; }
    if (fc && fc.attach) {
      out.attachments.push({ name: fc.attach, src: { type: 'file', n: file.n } });
      account(file.n, range(file.pages), `attached separately (${fc.attach})`);
      if (fc.nhdReport) {
        /*
          A whole-file NHD report skips the per-unit blank-statement check
          below, so the same rule ("a blank form helps no one", 2026-12-03) is
          applied here: when identify read the report's NHD statement /
          signature page(s) and none carries a seller signature or name, no
          statement page is pulled from this report into the package.
        */
        const spanLen = (s) => { const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(String(s || '')); return m ? Number(m[2] || m[1]) - Number(m[1]) + 1 : 99; };
        const sig = ((input.identified || {})[file.n] || []).filter((f) => /\bnhd\b|natural hazard/i.test(`${f.code || ''} ${f.name || ''}`) && /receipt|statement|signature|acknowledg/i.test(`${f.code || ''} ${f.name || ''}`) && spanLen(f.pages) <= 3);
        nhdReport = { ...file, unsignedStatement: sig.length > 0 && sig.every((f) => !String(f.signed || '').trim() && !String(f.seller || '').trim()) };
      }
      continue;
    }

    // Split the file into units, capping known single-page forms.
    const units = [];
    for (const f of file.forms || []) {
      const pages = [...f.pages].sort((a, b) => a - b);
      const cap = KNOWN_LEN[String(f.code || '').toUpperCase()];
      if (cap && pages.length > cap) {
        units.push({ ...f, pages: pages.slice(0, cap) });
        units.push({ name: '', code: '', pages: pages.slice(cap), split: `mapped as part of ${f.code} but past its ${cap} page(s)` });
      } else units.push({ ...f, pages });
    }
    const claimed = new Set(units.flatMap((u) => u.pages));
    const loose = range(file.pages).filter((p) => !claimed.has(p));
    if (loose.length) units.push({ name: '', code: '', pages: loose, split: 'pages no form claimed' });
    units.sort((a, b) => a.pages[0] - b.pages[0]);
    // Signature-only tail pages go back to the document before them.
    for (let i = 1; i < units.length; i++) {
      const u = units[i]; const prevU = units[i - 1];
      while (u.pages.length && tails.has(`${file.n}:${u.pages[0]}`) && u.pages[0] === prevU.pages[prevU.pages.length - 1] + 1) prevU.pages.push(u.pages.shift());
      if (!u.pages.length) { units.splice(i, 1); i--; }
    }
    // MERGE what the map split: consecutive pieces of the same titled document
    // (Wilson's permit report came back as 4), and an unidentified run that
    // sits right next to a report (a past deal's restoration report pages 31-36
    // before its photo report 37-61) joins that report.
    const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const isReport = (u) => !u.code && RX.report.test(u.name || '');
    const isBlank = (u) => !u.code && !String(u.name || '').trim();
    for (let i = 0; i < units.length - 1;) {
      const a = units[i]; const b = units[i + 1];
      const touching = b.pages[0] === a.pages[a.pages.length - 1] + 1;
      const sameDoc = touching && !a.code && !b.code && norm(a.name) && norm(a.name) === norm(b.name);
      const blankThenReport = touching && isBlank(a) && isReport(b);
      const reportThenBlank = touching && isReport(a) && isBlank(b);
      // A termite company's work order belongs to its report (100 Example Ave p99).
      const workOrder = touching && /termite|wood destroying/i.test(a.name || '') && /work order/i.test(b.name || '');
      if (sameDoc || blankThenReport || reportThenBlank || workOrder) {
        units.splice(i, 2, { name: isBlank(a) ? b.name : a.name, code: '', pages: [...a.pages, ...b.pages], merged: blankThenReport || reportThenBlank || workOrder });
        continue;
      }
      i++;
    }

    // A STATE BOOKLET'S CHAPTERS are mapped as their own documents (4180
    // 2026-10-23: the earthquake guide came back as "Homeowner's
    // Guide" + "Is your home bolted to its foundation?" + 9 more), and they went
    // into the package as unknown documents. Everything touching a booklet that
    // has no C.A.R. code and is not itself a form (the Residential Earthquake
    // Risk Disclosure Statement after the guide is a SELLER form and stays) is
    // part of the booklet.
    for (let i = 0; i < units.length - 1;) {
      const a = units[i]; const b = units[i + 1];
      const isBooklet = !a.code && RX.booklet.test(a.name || '');
      const touching = b.pages[0] === a.pages[a.pages.length - 1] + 1;
      const isForm = b.code || RX.eqDisclosure.test(b.name || '') || RX.bookletReceipt.test(b.name || '') || /disclosure|statement|advisory|addendum|questionnaire|report/i.test(b.name || '');
      if (isBooklet && touching && !isForm) {
        const booklets = a.booklets || [a.name];
        if (RX.booklet.test(b.name || '')) booklets.push(b.name);
        units.splice(i, 2, { ...a, pages: [...a.pages, ...b.pages], booklets });
        continue;
      }
      i++;
    }

    // REPORT RUNS INSIDE THE FILE: the NHD report's and the
    // prelim's sections, attached separately as one file each, as a whole
    /*
      WHAT IDENTIFY READ, WHERE THE MAP COULD NOT (plain facts, 2026-12-03).
      input.identified[n] = identify's forms with their pages (only when the
      plain facts are on). A document the map left untitled takes identify's
      name (a 17-page buyer disclosure addendum went out as "seller-provided
      documents"), and a form the SELLER SIGNED inside a vendor report or other
      untitled run is its own unit (the booklet receipt on page 60 of a 62-page
      NHD report went out with the report). A unit with a C.A.R. code is never
      split: the map's own form wins.
    */
    const pageList = (s) => { const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(String(s || '')); if (!m) return null; const a = Number(m[1]); const b = Number(m[2] || m[1]); return a >= 1 && b >= a && b - a <= 60 ? range(b - a + 1).map((k) => a + k - 1) : null; };
    for (const f of ((input.identified || {})[file.n] || [])) {
      const pg = pageList(f.pages);
      if (!pg || !String(f.name || '').trim()) continue;
      const signed = Boolean(String(f.signed || '').trim());
      const idx = units.findIndex((u) => !u.code && pg.every((p) => u.pages.includes(p)));
      if (idx < 0) continue;
      const u = units[idx];
      const untitled = !String(u.name || '').trim();
      if (!untitled && !signed) continue;
      if (u.pages.length === pg.length && !untitled) continue;
      const before = u.pages.filter((p) => p < pg[0]);
      const after = u.pages.filter((p) => p > pg[pg.length - 1]);
      units.splice(idx, 1, ...[before.length ? { ...u, pages: before } : null, { name: f.name, code: '', pages: pg, identified: true, signedForm: signed }, after.length ? { ...u, pages: after } : null].filter(Boolean));
    }
    /*
      A PREVIOUS SALE'S FORMS GO TO THE BUYER AS A SELLER DOCUMENT, SEPARATELY
      (Megan, 2026-12-03: "the previous sale goes as a seller document that will
      be included separately to the buyer"). Never in the package itself (plain
      facts: identify's pages + each copy's own signature date).
    */
    const prior = new Set(((input.priorSale || {})[file.n] || []).map(Number));
    if (prior.size) {
      const priorUnits = [];
      for (let i = units.length - 1; i >= 0; i--) {
        const u = units[i];
        if (!u.pages.length || !u.pages.every((p) => prior.has(p))) continue;
        priorUnits.unshift(u);
        units.splice(i, 1);
      }
      if (priorUnits.length) {
        const pages = priorUnits.flatMap((u) => u.pages).sort((a, b) => a - b);
        out.attachments.push({ name: 'Seller Report - Previous Sale Disclosures', src: { type: 'file', n: file.n, pages } });
        out.leftOut.push({ what: `${file.name}, p${span(pages)} (${priorUnits.map((u) => u.name || u.code || 'untitled').join('; ')})`, why: 'a previous sale\'s forms: attached separately as "Seller Report - Previous Sale Disclosures", not in the package' });
        account(file.n, pages, 'attached separately (previous sale)');
      }
    }
    /*
      A BLANK NHD STATEMENT PAGE STAYS OUT (Megan, 2026-12-03: "a blank form
      helps no one"). When identify reports the NHD signature page with no
      seller signature date and no seller name, that page goes with the NHD
      report attachment (or out), never into the package.
    */
    const blankNhd = new Set();
    for (const f of ((input.identified || {})[file.n] || [])) {
      if (!/\bnhd\b|natural hazard/i.test(`${f.code || ''} ${f.name || ''}`) || !/receipt|statement|signature|acknowledg/i.test(`${f.code || ''} ${f.name || ''}`)) continue;
      if (String(f.signed || '').trim() || String(f.seller || '').trim()) continue;
      for (const p of (pageList(f.pages) || [])) { blankNhd.add(p); blankStatementPages.add(`${file.n}:${p}`); }
    }
    for (let i = units.length - 1; i >= 0; i--) {
      const u = units[i];
      if (!blankNhd.size || !RX.nhdStatement.test(u.name || '') || !u.pages.every((p) => blankNhd.has(p))) continue;
      u.blankStatement = true;
    }

    /*
      THE NHD REPORT'S PAGES, AS IDENTIFY READ THEM (2026-12-18: a report whose
      section titles were not in nhdSection went into the package in pieces,
      although identify had named the whole run as the NHD report). When identify
      gives one natural hazard document more than 5 pages of a combined file,
      every page of it is the report, whatever the vendor calls its sections,
      including the vendor's own blank FHDS / DSDT copies. A form the seller
      signed is never part of the report, and neither is a C.A.R. form identify
      did not list as unsigned.
    */
    // Its own page reader: pageList stops at 61 pages, and these reports run past 90.
    const spanPages = (v) => { const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(String(v || '')); if (!m) return null; const a = Number(m[1]); const b = Math.min(Number(m[2] || m[1]), file.pages); return a >= 1 && b >= a ? range(b - a + 1).map((k) => a + k - 1) : null; };
    const ident = ((input.identified || {})[file.n] || []).map((f) => ({ f, pg: spanPages(f.pages) })).filter((x) => x.pg);
    const isNhdReport = (x) => x.pg.length > 5 && (/^nhd\b/i.test(x.f.code || '') || /\bnhd\b|natural hazard/i.test(x.f.name || ''));
    const formsOn = (u) => ident.filter((x) => !isNhdReport(x) && x.pg.some((p) => u.pages.includes(p)));
    const sellerSigned = (u) => Boolean(u.signedForm) || formsOn(u).some((x) => String(x.f.signed || '').trim());
    for (const r of ident.filter(isNhdReport)) {
      const inReport = new Set(r.pg);
      for (let i = units.length - 1; i >= 0; i--) {
        const u = units[i];
        const inside = u.pages.filter((p) => inReport.has(p));
        if (!inside.length || sellerSigned(u)) continue;
        if (u.code && (inside.length < u.pages.length || !formsOn(u).length)) continue;
        // An uncoded run that crosses the report's edge: only the report's pages leave.
        const outside = u.pages.filter((p) => !inReport.has(p));
        const part = { ...u, pages: inside, attachAs: 'Natural Hazard Disclosure Report' };
        if (!outside.length) { units[i] = part; continue; }
        const before = outside.filter((p) => p < inside[0]);
        const after = outside.filter((p) => p > inside[inside.length - 1]);
        units.splice(i, 1, ...[before.length ? { ...u, pages: before } : null, part, after.length ? { ...u, pages: after } : null].filter(Boolean));
      }
    }

    // NHD report or prelim file already is (classifyFile).
    for (const [as, strong, weak] of [['Natural Hazard Disclosure Report', RX.nhdSection, RX.nhdWeak], ['Preliminary Title Report', RX.prelimSection, RX.prelimWeak]]) {
      units.forEach((u) => {
        if (u.attachAs || u.code || sellerSigned(u)) return;
        const vendorPage = as.startsWith('Natural') && RX.nhdVendorPage.test(String(firstText[`${file.n}:${u.pages[0]}`] || ''));
        if (strong.test(u.name || '') || vendorPage) u.attachAs = as;
      });
      // A weak title, or an NHD statement page, joins a run it touches on either side.
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < units.length; i++) {
          const u = units[i];
          if (u.attachAs || u.code || sellerSigned(u) || !(weak.test(u.name || '') || (as.startsWith('Natural') && RX.nhdStatement.test(u.name || '')))) continue;
          const touch = (v) => v && v.attachAs === as && (v.pages[0] === u.pages[u.pages.length - 1] + 1 || u.pages[0] === v.pages[v.pages.length - 1] + 1);
          if (touch(units[i - 1]) || touch(units[i + 1])) u.attachAs = as;
        }
      }
    }
    for (const as of ['Natural Hazard Disclosure Report', 'Preliminary Title Report']) {
      const run = units.filter((u) => u.attachAs === as)
      if (!run.length) continue
      const pages = run.flatMap((u) => u.pages).sort((a, b) => a - b)
      // Only a real run: one stray page titled like a section is not a report.
      if (pages.length < 3) { run.forEach((u) => delete u.attachAs); continue }
      out.attachments.push({ name: as, src: { type: 'file', n: file.n, pages } })
      out.leftOut.push({ what: `${file.name}, p${span(pages)} (${as})`, why: `${as.startsWith('Natural') ? 'the NHD report' : 'the preliminary title report'} inside this file: attached separately as "${as}"` })
      if (as.startsWith('Natural')) nhdReport = nhdReport || { ...file, forms: run.map((u) => ({ name: u.name, pages: u.pages })) }
      // The NHD statement page stays in the package as well (her rule): only the report's own pages leave.
      for (const u of run) if (!RX.nhdStatement.test(u.name || '') || u.blankStatement) { account(file.n, u.pages, `attached separately (${as})`); u.gone = true }
    }
    for (const u of units) {
      if (!u.blankStatement || u.gone) continue;
      out.leftOut.push({ what: `${file.name}, p${span(u.pages)} (${u.name})`, why: 'a blank NHD statement page (no seller signature): never in the package' });
      account(file.n, u.pages, 'left out (blank NHD statement)');
      u.gone = true;
    }
    const keep = units.filter((u) => !u.gone)
    units.length = 0
    units.push(...keep)

    let prev = null;
    for (const u of units) {
      // A whole file the map could not title is named by its file name
      // ("JLM_Asbestos_Report-__3345_Rubio..." -> a report from the seller).
      if (!u.code && !String(u.name || '').trim() && u.pages.length === file.pages) {
        u.name = String(file.name || '').replace(/\.pdf$/i, '').replace(/\s*\(\d+\)\s*$/, '').replace(/[_]+/g, ' ').replace(/\s+-\s*/g, ' - ').replace(/\s+/g, ' ').trim();
      }
      if (!u.code && !String(u.name || '').trim()) {
        const t = String(firstText[`${file.n}:${u.pages[0]}`] || '');
        if (RX.bookletReceipt.test(t)) u.name = "Booklet receipt (Homeowner's Guide)";
        else if (/business arrangement disclosure/i.test(t)) u.name = 'Affiliated Business Arrangement Disclosure Statement';
      }
      let c = classify(u);
      // A file that IS a city's resale disclosure ("OrchardRetrofit.pdf"): its untitled pages go with it, not to the seller reports.
      if (RX.cityDisclosure.test(file.name || '') && !RX.cityReport.test(file.name || '') && (c.kind === 'UNKNOWN' || c.kind === 'REPORT')) c = { section: SECTION.FORMS, kind: 'CITY_DISCLOSURE' };
      const openFx = c.leave ? null : u.pages.map((p) => fxOpen.get(`${file.n}:${p}`)).find(Boolean);
      if (openFx) out.warnings.push(`${u.name || u.code} (${file.name} p${span(u.pages)}) is a purchase-agreement document still open on your list: kept in the package for the buyer's signature (not confirmed fully signed); once fully signed, file it as "${openFx}"`);
      const label = u.booklets && u.booklets.length > 1 ? `state booklets: ${u.booklets.join('; ')}` : (u.name || u.code || '(untitled)');
      const fxName = u.pages.map((p) => fxPages.get(`${file.n}:${p}`)).find(Boolean);
      if (fxName) {
        out.fx.push({ name: fxName, src: { type: 'file', n: file.n, pages: [...u.pages] } });
        out.leftOut.push({ what: `${file.name}, p${span(u.pages)} (${label})`, why: `purchase-agreement document: filed as "${fxName}", not part of the disclosures` });
        out.warnings.push(`"${fxName}" filed from ${file.name} p${span(u.pages)}: check every signature is there and tick it on the compliance list`);
        account(file.n, u.pages, `filed (${fxName})`);
        prev = null;
        continue;
      }
      // Wrong only if the document never names OUR number (another address
      // mentioned in passing is not a wrong report).
      const wrongWhy = u.pages.some((p) => goodPages.has(`${file.n}:${p}`)) ? null : u.pages.map((p) => wrongPages.get(`${file.n}:${p}`)).find(Boolean);
      if (wrongWhy) {
        out.leftOut.push({ what: `${file.name}, p${span(u.pages)} (${label})`, why: `wrong property: ${wrongWhy}; ask the listing side for the right one` });
        out.warnings.push(`${label} (${file.name} p${span(u.pages)}): ${wrongWhy}; left out, ask the listing side for the right one`);
        account(file.n, u.pages, 'left out (wrong property)');
        prev = null;
        continue;
      }
      if (c.leave) {
        out.leftOut.push({ what: `${file.name}, p${span(u.pages)} (${label})`, why: c.leave });
        if (c.warn) out.warnings.push(`${label} (${file.name} p${span(u.pages)}): ${c.leave}`);
        account(file.n, u.pages, 'left out');
        prev = null;
        continue;
      }
      // Pages the map ran PAST a form's usual length, right after the seller's
      // TDS/SPQ chain, are their attachments (a past deal p14-15: foundation
      // drawings after the SPQ's overflow addendum). A run that is really a
      // separate report was already merged into it above.
      //...and so are the pages past an SFLS (2026-12-02: "SFLS attachment added to seller reports").
      const pastSeller = c.kind === 'UNKNOWN' && u.split && /past its/.test(u.split) && prev && (prev.section === SECTION.SELLER || prev.kind === 'SFLS' || prev.code === 'SFLS');
      if ((c.kind === 'ADDENDUM' || c.kind === 'MLS_PROFILE' || pastSeller || (c.kind === 'UNKNOWN' && u.split && prev && prev.kind === 'REPORT')) && prev) {
        // Overflow / addenda / the SFLS's backing printouts / the tail of a report stay with what they follow.
        prev.pages.push(...u.pages);
        if (c.kind === 'UNKNOWN') out.warnings.push(`${file.name} p${span(u.pages)}: ${u.split}; kept with "${prev.label}"`);
        account(file.n, u.pages, `with ${prev.label}`);
        continue;
      }
      if (c.kind === 'ADDENDUM') c.section = SECTION.SELLER, c.order = 2;
      if (c.kind === 'MLS_PROFILE') { c.section = SECTION.FORMS; }
      if (c.kind === 'NHD_STATEMENT') nhdStatementPlaced = true;
      const code = String(u.code || '').toUpperCase();
      if (code && seenCodes.has(code) && !['TOA', 'ADM', 'AVID'].includes(code)) {
        out.warnings.push(`a second ${code} (${file.name} p${span(u.pages)}): both kept; check which one goes`);
      }
      if (code) seenCodes.add(code);
      if (c.warn) out.warnings.push(typeof c.warn === 'string' ? c.warn : `${file.name} p${span(u.pages)}: could not tell what "${label}" is; placed with the seller's documents`);
      const unit = { section: c.section, order: c.order || 0, kind: c.kind, code, label, src: { type: 'file', n: file.n }, pages: [...u.pages], file: file.name, seq: out.units.length };
      out.units.push(unit);
      account(file.n, u.pages, `section ${c.section}`);
      prev = unit;
    }
  }

  // Reports kept but not audited (skipped by name): long ones attached separately.
  for (const x of input.extras || []) {
    if (wrongExtras.has(x.key)) { out.leftOut.push({ what: x.name, why: `wrong property: ${wrongExtras.get(x.key)}` }); out.warnings.push(`${x.name}: ${wrongExtras.get(x.key)}; left out and flagged`); continue; }
    if (dupExtras.has(x.key)) { out.leftOut.push({ what: x.name, why: `duplicate of ${dupExtras.get(x.key)} (already in the package once)` }); continue; }
    if (x.fromDealFolder) out.warnings.push(`"${x.name}" is from the deal folder, not this delivery: added with the seller's reports, check it belongs`);
    const fc = classifyFile({ name: x.name, pages: x.pages || 0, forms: [] });
    if (fc && fc.leave) { out.leftOut.push({ what: x.name, why: fc.leave }); continue; }
    if (fc && fc.attach) { out.attachments.push({ name: fc.attach, src: x.src || { type: 'extra', key: x.key } }); continue; }
    // The booklet's signature page kept as its own file ("6 of 6 - Homeowner's
    // Guide - Signature.pdf", 100 Example Ave) is the booklet RECEIPT: an
    // additional form, closing that section, not a seller report.
    if (/\b6\s*(?:_|-)?\s*of\s*(?:_|-)?\s*6\b|signature/i.test(x.name) && (RX.booklet.test(x.name) || RX.bookletReceipt.test(x.name))) {
      out.units.push({ section: SECTION.FORMS, order: 0, kind: 'CIA', code: '', label: x.name.replace(/\.pdf$/i, ''), src: x.src || { type: 'extra', key: x.key }, pages: null, file: x.name, seq: out.units.length });
      continue;
    }
    const long = RX.homeInspection.test(x.name) || (x.pages || 0) > longPages;
    if (long) {
      // Its plain name, unless another attachment already has it: then its own file name, cleaned.
      let name = sellerReportName(reportNameFromFile(x.name));
      if (out.attachments.some((a) => a.name === name)) name = sellerReportName(reportNameFromFile(x.name, true));
      out.attachments.push({ name, src: x.src || { type: 'extra', key: x.key } });
    }
    // pagesKnown: an extra's whole length (it has no page list), for the paperwork total below.
    else out.units.push({ section: SECTION.REPORTS, order: 0, kind: 'REPORT', code: '', label: x.name.replace(/\.pdf$/i, ''), src: x.src || { type: 'extra', key: x.key }, pages: null, pagesKnown: x.pages || 0, file: x.name, seq: out.units.length });
  }

  // The city's report (9A) inside the delivery: its own attachment, whatever its length (Hayvenhurst, 2026-12-01).
  for (const u of out.units.filter((v) => v.kind === 'REPORT' && v.pages && RX.cityReport.test(v.label || ''))) {
    out.attachments.push({ name: 'City Report', src: { ...u.src, pages: u.pages } });
    out.leftOut.push({ what: `${u.file}, p${span(u.pages)} (${u.label})`, why: 'the city report (9A): attached separately as "City Report", not in the disclosures' });
    u.section = null;
  }
  // Long seller reports inside the delivery go out as separate attachments too.
  for (const u of out.units.filter((v) => v.section !== null && v.kind === 'REPORT' && v.pages && (v.pages.length > longPages || RX.homeInspection.test(v.label) || RX.homeWarranty.test(v.label)))) {
    if (RX.homeWarranty.test(u.label)) u.label = 'Home Warranty';
    else u.label = reportTitle(u, dupList, input.files || []) || u.label;
    out.attachments.push({ name: sellerReportName(u.label), src: { ...u.src, pages: u.pages } });
    out.leftOut.push({ what: `${u.file}, p${span(u.pages)} (${u.label})`, why: `${u.label === 'Home Warranty' ? 'home warranty' : 'long seller report'}: attached separately as "${sellerReportName(u.label)}"` });
    u.section = null;
  }

  /*
  THE SELLER'S PAPERWORK, TOGETHER AND OUT (Megan, 100 Example Ct, 2026-11-04:
    "we dont want even a 100 disclosure pckage to overwhelm the client"). One
    estimate is short, but a dozen of them, a contract and photos made 126
    pages inline, and the team pulled them out by hand and renumbered the
    email wrong. When what is left in the seller's documents runs past
    longPages, all of it goes as ONE attachment, in package order, named
    "Seller Report - Seller-Provided Documents"; long reports stay their own
    files above. Under it, the documents stay in the package as before.

    The booklet's signature page that came as its own file ("6 of 6 -
    Homeowner's Guide - Signature.pdf") is the booklet RECEIPT, which the
    buyer signs: an additional form, never paperwork.
  */
  // Also a file named as the hazard / booklet receipt ("35_-_Hazard_Receipt - need Buyer.pdf", 100 Example Ave).
  const receiptFile = (f) => (/\b6\s*(?:_|-)?\s*of\s*(?:_|-)?\s*6\b/i.test(f) && (RX.booklet.test(f) || RX.bookletReceipt.test(f))) || /(hazard|booklet)[\s_-]*receipt/i.test(f);
  for (const u of out.units.filter((v) => v.section === SECTION.REPORTS && v.file && receiptFile(v.file))) {
    u.section = SECTION.FORMS; u.kind = 'CIA'; u.label = u.file.replace(/\.pdf$/i, '');
    out.warnings = out.warnings.filter((w) => !w.startsWith(`${u.file} p`));
  }
  const paperwork = out.units.filter((u) => u.section === SECTION.REPORTS);
  const paperPages = paperwork.reduce((n, u) => n + (u.pages ? u.pages.length : u.pagesKnown || 0), 0);
  if (paperPages > longPages) {
    const name = 'Seller Report - Seller-Provided Documents';
    const ordered = paperwork.slice().sort((a, b) => a.seq - b.seq);
    out.attachments.push({ name, parts: ordered.map((u) => ({ src: u.src, pages: u.pages || null, label: u.label })) });
    for (const u of ordered) {
      out.leftOut.push({ what: u.pages ? `${u.file}, p${span(u.pages)} (${u.label})` : u.file, why: `the seller's paperwork (${paperPages} pages together): attached as "${name}"` });
      u.section = null;
    }
    out.warnings = out.warnings.filter((w) => !ordered.some((u) => u.file && w.startsWith(`${u.file} p`)));
    out.paperwork = { pages: paperPages, files: [...new Set(ordered.map((u) => u.file))].length, name };
  }

  // NHD statement: when none came separately, pull it out of the full report.
  if (!nhdStatementPlaced && nhdReport) {
    const st = (nhdReport.forms || []).find((f) => RX.nhdStatement.test(f.name || ''));
    if (st && (nhdReport.unsignedStatement || blankStatementPages.has(`${nhdReport.n}:${st.pages[0]}`))) out.warnings.push('the NHD statement page in the NHD report has no seller signature: not added; the signed NHD statement is still needed');
    else if (st) out.units.push({ section: SECTION.FORMS, order: 0, kind: 'NHD_STATEMENT', code: '', label: 'Natural Hazard Disclosure Statement (from the NHD report)', src: { type: 'file', n: nhdReport.n }, pages: [st.pages[0]], file: nhdReport.name, seq: out.units.length });
    else out.warnings.push('no NHD statement page found in the NHD report: add it by hand');
  }

  // Drop-ins.
  const d = input.dropIns || {};
  const hasListingMls = out.units.some((u) => u.kind === 'SFLS' && u.pages && u.pages.length > 1);
  const hasListingProfile = hasListingMls || out.units.some((u) => u.kind === 'LISTING_PROFILE');
  if (d.profile && !hasListingProfile) out.units.push({ section: SECTION.FORMS, order: 0, kind: 'PROFILE', label: 'Property Profile (drop-in)', src: d.profile, seq: out.units.length });
  else if (d.profile) out.leftOut.push({ what: 'our Property Profile', why: 'the listing side sent their own property printout (never two copies)' });
  if (d.mls && !hasListingMls) out.units.push({ section: SECTION.FORMS, order: 0, kind: 'MLS', label: 'MLS CLIENT TO SIGN (drop-in)', src: d.mls, seq: out.units.length });
  else if (d.mls) out.leftOut.push({ what: 'our MLS CLIENT TO SIGN', why: 'the listing side sent their own MLS printout (never two copies)' });
  if (d.ourAvid) out.units.push({ section: SECTION.AVIDS, order: 1, kind: 'OUR_AVID', label: "Our agent's AVID (drop-in, blank is correct)", src: d.ourAvid, seq: out.units.length });
  // Standard forms the compliance list wants that the listing side did not send,
  // from the deal's Audit Disclosures template (BHAA, LPD, WFDA ...; never DIA).
  for (const f of d.forms || []) {
    const c = classify({ code: f.code, name: f.label, pages: f.pages || [1] });
    if (c.leave) continue;
    out.units.push({ section: c.section || SECTION.ADVISORIES, order: c.order || 0, kind: c.kind || f.code, code: f.code, label: f.label, src: f.src, pages: f.pages || null, file: 'Audit Disclosures template', seq: out.units.length });
  }
  for (const b of d.ourBrokerage || []) out.units.push({ section: SECTION.OURS, order: 0, kind: 'OURS', label: b.label, src: b.src, pages: b.pages, seq: out.units.length });

  /*
    THE FRONT OF THE PACKAGE, IN HER ORDER (Megan, 2026-11-05: "default order
    should be TDS, SPQ, (addendums extras to the SPQ), EQ Risk Statement,
    Solar, SWPI, FHDS, SFLS, prop profile, MLS, then...AVIDS...then the rest";
    the NHD statement "right before the FHDS"; "PSD, that can go after the
    SPQ"). The seller's own written disclosures follow the SPQ; WBSA with the
    SWPI. LPD and WHSD/WCMD follow the AVIDs (2026-12-01). Every one of these sits in the
    seller's section, before the AVIDs; the rest (the seller's documents and
    reports, the booklet receipt, advisories, brokerage) follows the AVIDs.
  */
  for (const u of out.units) {
    const r = frontRank(u);
    if (r == null || !u.section) continue;
    u.section = SECTION.SELLER;
    u.order = r;
  }

  // Order: section, then within section the rulebook's sub-order.
  const formRank = (u) => {
    if (u.section !== SECTION.FORMS) return 0;
    if (u.kind === 'NHD_STATEMENT') return 0;
    if (u.kind === 'FHDS') return 1;
    if (u.kind === 'SFLS' || u.kind === 'PROFILE' || u.kind === 'MLS' || u.kind === 'LISTING_PROFILE') return 2 + (u.kind === 'SFLS' ? 0 : u.kind === 'PROFILE' || u.kind === 'LISTING_PROFILE' ? 0.1 : 0.2);
    // The booklet acknowledgement closes the additional forms (her a past deal order).
    if (u.kind === 'CIA' || /consumer information acknowledg/i.test(u.label || '')) return 4;
    return 3;
  };
  const avidRank = (u) => (u.kind === 'OUR_AVID' ? 1 : 0);
  // The NHD statement goes right before the FHDS; with no FHDS it still leads
  // the additional forms (= right after the seller's section, before any AVID).
  out.units = out.units.filter((u) => u.section)
    .sort((a, b) => a.section - b.section || (a.order || 0) - (b.order || 0) || formRank(a) - formRank(b) || avidRank(a) - avidRank(b) || a.seq - b.seq);

  out.accounted = accounted;
  out.guide = guideSections(out.units);
  return out;
}

/**
 * A better name for a separate seller report than the map's page title: what
 * the delivered copies of the same pages were called (on one deal: the map said
 * "Photo Report" for pages that came separately as "Mitigation Letter" and
 * "Roman Restoration"; Megan named it "Restoration Report").
 */
const REPORT_NAMES = [
  [/restor|mitigation|remediation|water damage/i, 'Restoration Report'],
  [/home inspection|property inspection|pre-?listing inspection|general inspection/i, 'Home Inspection'],
  [/termite|wood destroying|pest/i, 'Termite Report'],
  [/roof/i, 'Roof Report'],
  [/sewer|lateral/i, 'Sewer Report'],
  [/chimney/i, 'Chimney Report'],
  [/mold/i, 'Mold Report'],
  [/permit/i, 'Permit Report'],
];
function reportTitle(u, dups, files) {
  if (!u.pages || u.src.type !== 'file') return '';
  const names = [u.label];
  const fileName = new Map(files.map((f) => [f.n, f.name]));
  for (const d of dups) {
    if (d.ofN !== u.src.n || !d.pages || !d.pages.some((p) => u.pages.includes(p))) continue;
    names.unshift(d.n != null ? fileName.get(d.n) || '' : d.name || '');
  }
  for (const [rx, title] of REPORT_NAMES) if (names.some((n) => rx.test(n))) return title;
  return '';
}

/**
 * A whole file's report name, in plain words: what REPORT_NAMES calls it, else
 * its file name without form codes or colons (1120 Pan, 2026-11-04: "SPQ:TDS:
 * Termite Clearance:General Inspection Pan Court 2021.pdf" would have named
 * an attachment the buyer email refuses, form codes and all).
 */
function reportNameFromFile(name, fileNameOnly = false) {
  const base = String(name || '').replace(/\.pdf$/i, '');
  if (!fileNameOnly) for (const [rx, title] of REPORT_NAMES) if (rx.test(base)) return title;
  return base
    .replace(/\b(TDS|SPQ|AVIDs?|NHD|SFLS|WCMD|WHSD|SBSA|MCA|BHAA|WFDA|FHDS|DSDT|LPD|RCSD(?:-[SB])?|AAA|ABA|TOA|RFR|PSD|DIA|ESD|BIE|SXA|FIRPTA|RPA|BRBC|ADM)\b/g, ' ')
    .replace(/[:_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s-]+|[\s-]+$/g, '')
    .trim() || 'Seller Document';
}

function sellerReportName(name) {
  const base = String(name || '').replace(/\.pdf$/i, '').replace(/^\d+\.\s*/, '').replace(/\s+-\s+(seller|buyer)$/i, '').trim();
  return `Seller Report - ${base.replace(/\b\w/g, (c) => c.toUpperCase())}`;
}

/**
 * The end section's documents, as formal titles (Megan, 3725 Ramboz,
 * 2026-10-28: the conversational labels read "flippant to send a buyer").
 */
const OTHER_WORDS = [
  [(u) => /^(AS|FIRPTA|QS)$/.test(u.code) || /non-?foreign|firpta/i.test(u.label), "Seller's Non-Foreign Status Affidavit"],
  [(u) => u.code === 'SPT' || /supplemental.*property tax/i.test(u.label), 'Supplemental Property Tax Notice'],
  [(u) => u.code === 'BIE' || /investigation elections/i.test(u.label), 'Buyer Inspection Elections'],
  [(u) => u.code === 'BIW' || /investigation waiver/i.test(u.label), 'Buyer Inspection Waiver'],
  [(u) => u.code === 'RFR' || /receipt for reports/i.test(u.label), 'Receipt for Reports'],
  [(u) => u.code === 'SXA' || /seller.*exchange/i.test(u.label), "Seller's Exchange Addendum"],
  [(u) => u.code === 'BUO' || /back.?up offer/i.test(u.label), 'Back-Up Offer Addendum'],
  [(u) => u.code === 'CR' || /contingency removal/i.test(u.label), 'Contingency Removal'],
];
const joinAnd = (words) => words.join(', ').replace(/, ([^,]*)$/, ' and $1');
function otherLabel(units) {
  const words = [];
  let unknown = 0;
  for (const u of units) {
    const hit = OTHER_WORDS.find(([test]) => test(u));
    if (hit && !words.includes(hit[1])) words.push(hit[1]);
    else if (!hit) unknown++;
  }
  if (unknown) words.push('Additional Forms for Your Signature');
  return words.length ? joinAnd(words) : 'Forms for Your Signature';
}

/**
 * The page ranges, labelled like a table of contents: formal titles, never
 * conversational ("Documents from the seller and additional forms", "Standard
 * advisories" read flippant to a buyer; Megan, 3725 Ramboz, 2026-10-28).
 */
/** Where a unit sits in the front group (frontRank order), or null when it is not one of them. */
const FRONT = [
  [(u) => u.code === 'ESD', 0],
  [(u) => u.kind === 'TDS', 1],
  [(u) => u.kind === 'SPQ', 2],
  [(u) => u.kind === 'SELLER_WRITTEN' || /seller'?s?\s+supplemental\s+disclosure|supplemental\s+disclosure\s+addendum/i.test(u.label || ''), 3],
  [(u) => u.code === 'PSD', 4],
  [(u) => u.code === 'EQ' || RX.eqDisclosure.test(u.label || ''), 5],
  [(u) => u.code === 'SOLAR', 6],
  [(u) => u.code === 'SWPI', 7],
  [(u) => u.code === 'WBSA', 8],
  [(u) => u.kind === 'NHD_STATEMENT', 9],
  [(u) => u.code === 'FHDS' || u.kind === 'FHDS', 10],
  [(u) => u.code === 'SFLS' || u.kind === 'SFLS', 11],
  [(u) => u.kind === 'PROFILE' || u.kind === 'LISTING_PROFILE', 12],
  [(u) => u.kind === 'MLS', 13],
  // LPD, WHSD and WCMD are "the rest", after the AVIDs (Megan, 2026-12-01, 747
  // Robinson St: "the AVID should have gone after the SFLS/Prop Profile/MLS").
];
function frontRank(u) {
  const hit = FRONT.find(([test]) => test(u));
  return hit ? hit[1] : null;
}

function guideSections(units) {
  const groups = [
    { secs: [SECTION.SELLER], label: 'Seller Disclosures' },
    { secs: [SECTION.AVIDS], label: null },
    { secs: [SECTION.REPORTS, SECTION.FORMS], label: null },
    { secs: [SECTION.ADVISORIES, SECTION.OURS], label: null },
    { secs: [SECTION.OTHER], label: null },
  ];
  const has = (s) => units.some((u) => u.section === s);
  const listingAvid = units.some((u) => u.kind === 'AVID');
  const ourAvid = units.some((u) => u.kind === 'OUR_AVID');
  groups[1].label = listingAvid && ourAvid ? 'Agent Visual Inspection Disclosures' : listingAvid ? "Listing Agent's Visual Inspection Disclosure" : "Buyer's Agent's Visual Inspection Disclosure";
  groups[2].label = joinAnd([
    has(SECTION.REPORTS) ? 'Seller-Provided Documents' : '',
    has(SECTION.FORMS) ? 'Supplemental Disclosures' : '',
  ].filter(Boolean));
  groups[3].label = has(SECTION.OURS) ? (has(SECTION.ADVISORIES) ? 'California Advisories and Brokerage Disclosures' : 'Brokerage Disclosures') : 'California Advisories';
  // NEVER "Other documents" (Megan, 100 Example Ave, 2026-10-26: "absolutely not do
  // we say that to a buyer"). Name what is there.
  groups[4].label = otherLabel(units.filter((u) => u.section === SECTION.OTHER));
  return groups.filter((g) => g.secs.some(has)).map((g) => ({ sections: g.secs, label: g.label }));
}

const range = (n) => Array.from({ length: n }, (_, i) => i + 1);
const span = (pages) => (pages.length === 1 ? `${pages[0]}` : `${pages[0]}-${pages[pages.length - 1]}`);

module.exports = {
  isExecutedContractFile, planPackage, classify, classifyFile, sellerReportName, guideSections, SECTION };
