// netlify/functions/disclosure-intake-check-background.js
//
// ============================================================================
// KEEVA — Buyer-side Disclosure Intake: missing-docs check
// ============================================================================
// When we REP THE BUYER, the listing side emails the seller's disclosures (often
// across several emails, as combined PDFs or many single-form PDFs). This reads
// the incoming PDFs, identifies the REAL CAR forms actually included, accumulates
// them per deal (keyed by the property address read off the forms), and
// reconciles the running set against THAT deal's audit list (the Disclosures
// section). It reports present / still-needed / verify so a TC knows what is
// still outstanding. Non-blocking, draft/heads-up only.
//
// Mirrors the signature-audit + disclosure-review pattern: async BACKGROUND
// function (Opus is slower than Netlify's ~10s sync limit), Opus 4.8, result
// POSTed to a Zapier catch hook that updates a Process Street comment and/or
// drafts a chase email.
//
// ----------------------------------------------------------------------------
// FLOW
//   Gmail label "Buyer Signed Disclosures" -> Zapier -> POST here:
//     { auditList, documents:[{name,url?|base64?}], propertyAddress?, callbackUrl? }
//   This function:
//     1. Loads each PDF (fetched from url, or base64 in the body).
//     2. Opus identifies the REAL forms present + reads the property address.
//        (A form is only "present" if its own pages are in the package — NOT if
//         it is merely cross-referenced inside another form.)
//     3. Merges the new forms into the per-deal received-set (blob, keyed by
//        normalized address) so deliveries accumulate across emails.
//     4. Opus reconciles the accumulated set against the audit list (Disclosures
//        section), handling shorthand + conditionals.
//     5. POSTs { present, still_needed, verify, not_applicable, ps_comment } to
//        the callback (Zap B).
//
// Two integration points are intentionally INPUTS, not hard-coded, so the Zap
// wiring can be finalized separately:
//   - the audit list arrives in the request body (however Zapier supplies it).
//   - documents arrive as fetchable URLs (preferred — Netlify caps request
//     bodies ~6MB, and packages run larger) or inline base64 for small/testing.
// ============================================================================

console.log('[disclosure-intake] module loading');

const crypto = require('crypto');
const { getStore } = require('@netlify/blobs');
const { canonicalAddress } = require('./lib/address');
const { isBrushClearanceExempt } = require('./lib/property-type');
const { parseRequestBody } = require('./lib/parse-body');
const usageLog = require('./lib/usage-log');
const { callClaude: callClaudeShared } = require('./lib/claude');
// Crisp-render dependency: pdf-parse (pdfjs under the hood) with its CanvasFactory polyfill,
// which rasterizes pages server-side so Netlify Functions don't need the native canvas package.
// pdf-lib is deliberately NOT used here any more — see pdfPageCount() for why.
const { CanvasFactory } = require('pdf-parse/worker');
const { PDFParse } = require('pdf-parse');

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
// Env-selectable for the model comparison (2026-10-09); unset = unchanged.
// The identify cache key includes MODEL, so a switch never serves the old model's answer.
const MODEL = process.env.INTAKE_MODEL || 'claude-opus-4-8';
const CALLBACK_URL_ENV = process.env.DISCLOSURE_INTAKE_CALLBACK_URL || '';

// Published-CSV URL of the master "audit lists" Google Sheet (one row per deal:
// property address + that deal's required disclosure docs). The opening
// automation writes a row; the function looks up the deal by address here. If
// unset, the audit list must be passed in the request body instead.
const AUDIT_LIST_CSV_URL = process.env.AUDIT_LIST_CSV_URL || '';

// Published-CSV URL of the "Current Form Versions" Google Sheet (form code/name ->
// current revision MM/YY). Maintained by the TC, updated ~1-2x/year as CAR releases
// new versions. The intake flags any received form whose printed revision is OLDER
// than the current. If unset, version checking is skipped.
const FORM_VERSIONS_CSV_URL = process.env.FORM_VERSIONS_CSV_URL || '';

// Per-deal accumulation lives here, keyed by normalized property address.
const STATE_STORE = 'disclosure-intake-state';

// Memoized identify() results live here, keyed by a hash of the documents themselves.
const IDENTIFY_CACHE_STORE = 'disclosure-intake-identify-cache';

// Safety cap on a single document we will pull into memory / send to the model.
const MAX_DOC_BYTES = 28 * 1024 * 1024;
// Cumulative inflated bytes allowed out of one archive. See the collectPdfs call.
const MAX_UNZIP_TOTAL_BYTES = 120 * 1024 * 1024;
// Refuse a fetch larger than this outright. A Dropbox whole-folder zip is ~105MB;
// anything much past that is a folder nobody meant to send us for a disclosure
// audit, and buffering it is how this function dies with no useful log line.
const MAX_FETCH_BYTES = 160 * 1024 * 1024;
// A WHOLE-FOLDER ZIP may be bigger (2026-11-23: 178.6MB, of
// which ONE geology report in "Receipt for reports" was 154MB; the disclosures
// were 25MB). Its bulk is never inflated: collectPdfs skips report folders and
// oversized entries from the zip index. Only the compressed bytes are held.
const MAX_FETCH_ZIP_BYTES = 400 * 1024 * 1024;

// Items the BUYER side assembles in-house (title/MLS/AVID/receipts). Never request
// these from the listing side and don't count them as "still needed" — they move to
// a "prepared by us" bucket so the TC still sees them on our own to-do. Editable;
// extend with the DISCLOSURE_PREPARED_BY_US env (comma-separated keywords).
// DIA: we technically don't need it. "Los Angeles County Local Area Disclosures":
// not a county requirement; we add our own per-brokerage version. WFDA: our brokerage
// supplies its own. All are ours to handle, so never request them from the listing side.
// Forms we never chase the listing side for. The test is the SIGNATURE, not the deal:
// if a form requires only the BUYER to sign, the listing side has nothing to send us, so
// requesting it is noise. Add a form here when it is buyer-signature-only; keep deal- or
// brokerage-specific exceptions in the per-property audit list instead, or a form we
// genuinely need chased would be silently suppressed on every file.
const PREPARED_BY_US_DEFAULTS = [
  'property profile', 'mls client', 'ba avid', 'receipt for reports', 'rfr',
  'dia', 'los angeles county local area', 'wfda',
  'bhaa',
  // Buyer-investigation items: the buyer either orders the inspection or signs a
  // Buyer Inspection Waiver (BIW). Audit-list lines like "Property Inspections or
  // BIW" / "Termite Inspection or BIW" are buyer-signature-only, so we never chase
  // the listing side for them. Keying on 'biw' catches both via the "or BIW" token
  // without mis-bucketing a genuinely seller-provided pest report.
  'biw',
  // OUR brokerage's affiliate disclosure is ours to produce, so it belongs here and is never
  // chased from the listing side. See COOPERATING_BROKER_LABEL: an affiliate disclosure that
  // ARRIVES in the delivery is the other side's and must not be mistaken for this one.
  'brokerage affiliate', 'affiliated business',
];

// A brokerage affiliate / affiliated business disclosure that ARRIVES in a delivery belongs to the
// COOPERATING (listing-side) broker. It is NOT our brokerage's own affiliate disclosure, and
// matching it to our compliance-list item marked "Brokerage Affiliate Disclosures (Anvil Real
// Estate)" as satisfied by a document that has nothing to do with Anvil. They are two different
// documents from two different brokerages that happen to share a form name.
//
// So they are decoupled: what arrives is listed under its own label, and OUR item stays in
// PREPARED BY US where it can still be produced.
const COOPERATING_BROKER_LABEL = 'Cooperating Broker Disclosures';
const isBrokerageAffiliate = (name) => /brokerage\s*affiliate|affiliated\s*business\b/i.test(String(name || ''));
function isPreparedByUs(name) {
  const n = String(name || '').toLowerCase();
  const keys = PREPARED_BY_US_DEFAULTS.concat(
    (process.env.DISCLOSURE_PREPARED_BY_US || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
  // Whole-word match so a short key like "dia" can't catch a substring of another item.
  return keys.some((k) => k && new RegExp('\\b' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(n));
}

// ----------------------------------------------------------------------------
// EXEMPT SELLER (ESD). When an Exempt Seller Disclosure is in the received set,
// the deal is on the exempt path even though the compliance list was built for a
// regular deal. The ESD is the legal SUBSTITUTE for the TDS and the SPQ, so both
// are satisfied. On the exempt path the FHDS and the Residential Earthquake
// Hazards Report (the seller's pre-1960 report; audit lists read it as "Earthquake
// Hazard Report 1960") are NOT required, and the WHSD IS. Deterministic so it
// fires every time an ESD arrives, never left to the model. Mutates the reconcile
// result in place and returns a small summary for the heads-up alert. Only the
// seller's earthquake REPORT is dropped, never the earthquake booklet receipt or
// the guide (those carry "receipt" / "booklet" / "guide", excluded below).
// ----------------------------------------------------------------------------
const RX_ESD = /\besd\b|exempt\s*seller\s*disclosure/i;
const RX_TDS = /\btds\b|transfer\s*disclosure\s*statement/i;
const RX_SPQ = /\bspq\b|seller\s*property\s*questionnaire/i;
const RX_FHDS = /\bfhds\b|fire\s*hardening/i;
const RX_EQ_REPORT = /earthquake\s*hazards?\s*report|residential\s*earthquake/i;
const RX_EQ_KEEP = /receipt|booklet|guide/i;
const RX_WHSD = /\bwhsd\b|water\s*heater[\s\S]{0,40}smoke\s*(alarm|detector)|smoke\s*(alarm|detector)[\s\S]{0,40}water\s*heater/i;

function receivedHas(received, rx) {
  return (received || []).some((f) => rx.test(`${(f && f.code) || ''} ${(f && f.name) || ''}`));
}

const RX_AVID = /\bavid\b|agent\s*visual\s*inspection/i;
// "LA AVID", "LA AVID #2". Must not match "BA AVID": ours, prepared in-house.
const RX_LA_AVID = /\bla\s*avid\b/i;

/**
 * Any AVID that arrives satisfies the listing agent's AVID.
 *
 * WHY DETERMINISTIC: identify only returns {code, name, revision}, so reconcile
 * sees a bare "AVID — Agent Visual Inspection Disclosure" with no side or
 * brokerage on it, while the audit list carries BOTH "LA AVID" and "BA AVID".
 * The model therefore had to guess which one it satisfied. On 14018 Valley
 * Vista it credited BA AVID (which then swept into prepared-by-us) and left
 * LA AVID outstanding, so a filled, DocuSigned AVID sitting on pages 22-24 was
 * chased from the listing side as missing.
 *
 * The reasoning that makes this safe: this pipeline is buyer-side only (see the
 * reconcile prompt), and our own BA AVID is prepared in-house and never arrives
 * by email. So an AVID in a listing-side delivery can only be theirs.
 *
 * Megan confirmed the rule 2026-09-02: "any AVID that arrives satisfies."
 */
function applyAvidRule(result, received) {
  if (!result || !receivedHas(received, RX_AVID)) return { applied: false };

  const still = Array.isArray(result.still_needed) ? result.still_needed : [];
  const present = Array.isArray(result.present) ? result.present : [];
  const satisfied = [];
  const kept = [];
  for (const item of still) {
    if (RX_LA_AVID.test(String(item))) satisfied.push(String(item));
    else kept.push(item);
  }
  if (!satisfied.length) return { applied: false };

  for (const s of satisfied) if (!present.some((p) => String(p) === s)) present.push(s);
  result.still_needed = kept;
  result.present = present;

  // A duplex list carries "LA AVID" AND "LA AVID #2" (one per unit). The AVID
  // form has its own "for ALL units (or only unit(s) ___)" checkbox, so one form
  // CAN cover both, but we do not get to assume it did. Credit them and hand the
  // coverage question to a human rather than chasing a form that may already be
  // complete.
  let note = '';
  if (satisfied.length > 1) {
    note = 'more than one LA AVID is on the list (one per unit); confirm the received AVID is marked '
      + 'for ALL units rather than a single unit';
    result.verify = Array.isArray(result.verify) ? result.verify : [];
    result.verify.push({ item: 'LA AVID', note });
  }
  return { applied: true, satisfied, note };
}

// ----------------------------------------------------------------------------
// THE SELLER'S EARTHQUAKE REPORT, WHATEVER THE LIST CALLS IT.
//
// Audit lists name it "Earthquake Hazard Report 1960" (the pre-1960 construction
// trigger). C.A.R.'s current form is titled "Residential Earthquake Risk
// Disclosure Statement", and identify reports it together with its source
// booklet in parentheses:
//
//   Residential Earthquake Risk Disclosure Statement (Homeowner's Guide to Earthquake Safety)
//
// Those two strings share not one word, so reconcile left the list item
// outstanding on a past deal (2026-09-14) while the signed, executed form
// sat in the package and identify had already named it. Deterministic, like
// applyAvidRule, so a shorthand the model has not been shown cannot chase a form
// that already arrived.
//
// MATCHED ON THE FORM TITLE, not on "earthquake but not guide". RX_EQ_KEEP
// (/receipt|booklet|guide/i) exists to stop the booklet receipt satisfying the
// report, but the real form's identify name CONTAINS "Guide" in that
// parenthetical, so gating the received side on RX_EQ_KEEP would reject the very
// form being credited. The booklet receipt is excluded by receipt/booklet/
// pamphlet alone, which its name ("Earthquake/Environmental Hazards Booklet
// Receipt") carries and the report's name does not. Both are in this same
// packet, so this distinction is load-bearing, not hypothetical.
// ----------------------------------------------------------------------------
// ----------------------------------------------------------------------------
// THE NHD STATEMENT, WHATEVER IDENTIFY CALLS IT.
//
// The signed one-page "Natural Hazard Disclosure Statement" is what her
// "NHD Statement" line asks for, and IDENTIFY_PROMPT deliberately names that
// page "NHD Receipt" (it is the signature/acknowledgment page). The two names
// never met, so on a past deal (2026-10-23) "NHD_Stmnt.pdf" sat in the
// email while the reply asked for the NHD Statement. Deterministic, like
// applyAvidRule. The full multi-page NHD report alone does NOT satisfy it.
// ----------------------------------------------------------------------------
const RX_NHD_STATEMENT_ITEM = /\bnhd\s*(?:statement|stmt|stmnt)\b|natural\s*hazards?\s*disclosure\s*statement/i;
const RX_NHD_STATEMENT_FORM = /\bnhd\s*(?:receipt|statement|stmt|stmnt)\b|natural\s*hazards?\s*disclosure\s*statement/i;

/*
  A BLANK SIGNATURE PAGE IS NOT THE STATEMENT (Megan, 2026-12-03). A vendor's NHD
  report carries its own signature page; when no seller has signed it (no
  signature date and no seller name read on any copy), the statement has not
  been delivered, so "NHD Statement" is asked for ("NHD Statement signed"),
  never counted as received. A copy with something on its seller line still
  satisfies it, as before: a date the reader missed is a check, not a chase.
*/
const nhdCopySigned = (f) => Boolean(String((f && f.signed) || '').trim() || String((f && f.seller) || '').trim());

/*
  TDS SECTION III DECIDES THE LISTING AGENT'S AVID (Megan, 2026-12-03: "yes
  that is the rule for every deal"). The listing agent's inspection disclosure
  is Section III itself when they checked "Agent notes no items for disclosure"
  or wrote their own items; only "See attached AVID" promises an AVID. So with
  "no_items" or "notes", an LA AVID line is not requested (not applicable, with
  the reason). "avid" keeps it requested if it is missing; "none" keeps today's
  behaviour (the email asks the agent to check a box).
*/
const RX_LA_AVID_ITEM = /\b(la|listing\s+agent'?s?)\s*avid\b|\bavid\s*-?\s*la\b/i;
function applyTdsSectionIIIRule(result, keyAnswers) {
  const box = String((keyAnswers && keyAnswers.tds_section_iii) || 'na').toLowerCase();
  if (!result || !['no_items', 'notes'].includes(box)) return { applied: false };
  const still = Array.isArray(result.still_needed) ? result.still_needed : [];
  const retired = still.filter((i) => RX_LA_AVID_ITEM.test(String(i)));
  if (!retired.length) return { applied: false };
  result.still_needed = still.filter((i) => !retired.includes(i));
  const why = box === 'no_items' ? 'TDS Section III: the listing agent noted no items for disclosure, so no AVID is coming'
    : 'TDS Section III: the listing agent wrote their inspection items on the TDS, so no AVID is coming';
  result.not_applicable = [...(Array.isArray(result.not_applicable) ? result.not_applicable : []), ...retired.map((item) => ({ item: String(item), note: why }))];
  return { applied: true, box, retired: retired.map(String) };
}

function applyNhdStatementRule(result, received) {
  const copies = (received || []).filter((f) => RX_NHD_STATEMENT_FORM.test(`${(f && f.code) || ''} ${(f && f.name) || ''}`));
  if (!result || !copies.length) return { applied: false };
  const still = Array.isArray(result.still_needed) ? result.still_needed : [];
  const present = Array.isArray(result.present) ? result.present : [];
  if (!copies.some(nhdCopySigned)) {
    // Only blank copies: the item goes back to still needed, whatever reconcile said.
    const items = [...present, ...still].filter((i) => RX_NHD_STATEMENT_ITEM.test(String(i)));
    if (!items.length) return { applied: false };
    result.present = present.filter((i) => !items.includes(i));
    result.still_needed = [...still.filter((i) => !items.includes(i)), ...new Set(items)];
    return { applied: true, unsigned: true, requested: [...new Set(items.map(String))] };
  }
  const satisfied = still.filter((i) => RX_NHD_STATEMENT_ITEM.test(String(i)));
  if (!satisfied.length) return { applied: false };
  result.still_needed = still.filter((i) => !satisfied.includes(i));
  for (const x of satisfied) if (!present.some((p) => String(p) === String(x))) present.push(x);
  result.present = present;
  return { applied: true, satisfied: satisfied.map(String) };
}

const RX_EQ_REPORT_FORM = /residential\s*earthquake\s*(?:hazards?|risk)\s*(?:disclosure|report)|earthquake\s*(?:risk|hazards?)\s*disclosure\s*statement|earthquake\s*hazards?\s*report/i;
const RX_EQ_NOT_THE_REPORT = /\breceipts?\b|\bbooklet\b|\bpamphlet\b/i;

function applyEarthquakeReportRule(result, received) {
  const hasReport = (received || []).some((f) => {
    const s = `${(f && f.code) || ''} ${(f && f.name) || ''}`;
    return RX_EQ_REPORT_FORM.test(s) && !RX_EQ_NOT_THE_REPORT.test(s);
  });
  if (!result || !hasReport) return { applied: false };

  const still = Array.isArray(result.still_needed) ? result.still_needed : [];
  const present = Array.isArray(result.present) ? result.present : [];
  const satisfied = [];
  const kept = [];
  for (const item of still) {
    const s = String(item);
    // RX_EQ_KEEP is right on the NEEDED side: a list item asking for the booklet
    // RECEIPT is a different obligation and this report does not satisfy it.
    if (RX_EQ_REPORT.test(s) && !RX_EQ_KEEP.test(s)) satisfied.push(s);
    else kept.push(item);
  }
  if (!satisfied.length) return { applied: false };

  for (const s of satisfied) if (!present.some((x) => String(x) === s)) present.push(s);
  result.still_needed = kept;
  result.present = present;
  return { applied: true, satisfied };
}

// ----------------------------------------------------------------------------
// WHAT A COMPLIANCE-LIST "VERIFY" ITEM ACTUALLY IS, once we know whether the form
// it checks is in hand. Pure on purpose: this decides whether a required
// disclosure gets chased, and the last two silent misses in this pipeline were
// both decisions buried inside a 500-line function where nothing could test them.
//
//   'verify'          the form is here; a human should eyeball the answer
//   'request'         the form is NOT here, so this is a missing document
//   'covered'         not here, but the form is already being requested by name
//   'not-applicable'  not owed at all on the exempt path
// ----------------------------------------------------------------------------
function verifyItemDisposition({ label, requiresForm, formPresent, stillNeeded, exempt }) {
  if (!requiresForm || formPresent) return 'verify';
  const t = String(label || '');
  if (exempt && (RX_FHDS.test(t) || (RX_EQ_REPORT.test(t) && !RX_EQ_KEEP.test(t)))) return 'not-applicable';
  // Only the form's OWN name being on the request list covers this line. An item
  // that never names the form it depends on ("HOA disclosures", read off SPQ
  // section 14) is not covered by a request for the SPQ.
  if (requiresForm.test(t) && (stillNeeded || []).some((x) => requiresForm.test(String(x)))) return 'covered';
  return 'request';
}

function applyExemptSellerRules(result, received) {
  if (!result || !receivedHas(received, RX_ESD)) return { exempt: false };

  const still = Array.isArray(result.still_needed) ? result.still_needed : [];
  const na = Array.isArray(result.not_applicable) ? result.not_applicable : [];
  const present = Array.isArray(result.present) ? result.present : [];

  const isEqReport = (s) => RX_EQ_REPORT.test(s) && !RX_EQ_KEEP.test(s);
  const retire = (s) => RX_TDS.test(s) || RX_SPQ.test(s) || RX_FHDS.test(s) || isEqReport(s);
  const hasWhsd = (arr) => arr.some((x) => RX_WHSD.test(String(x && x.item != null ? x.item : x)));

  const removed = [];
  const kept = [];
  for (const item of still) {
    if (retire(String(item))) {
      removed.push(String(item));
      na.push({ item: String(item), note: 'Seller is exempt, not required (ESD received in lieu of TDS/SPQ)' });
    } else {
      kept.push(item);
    }
  }

  // WHSD is required on the exempt path: present if we have it, otherwise request it.
  const whsdReceived = receivedHas(received, RX_WHSD);
  if (whsdReceived) {
    for (let i = kept.length - 1; i >= 0; i--) if (RX_WHSD.test(String(kept[i]))) kept.splice(i, 1);
    if (!hasWhsd(present)) present.push('WHSD');
  } else if (!hasWhsd(kept)) {
    kept.push('WHSD');
  }

  result.still_needed = kept;
  result.not_applicable = na;
  result.present = present;
  return { exempt: true, removed, whsdReceived };
}

// ----------------------------------------------------------------------------
// HISTORICAL DOCUMENTS FROM A PRIOR SALE OF THE SAME PROPERTY.
//
// 2026-09-17: a listing side sent the current seller's disclosures as
// attachments AND a Dropbox link to the property's PREVIOUS sale. That prior
// sale was an exempt trust sale, so its package carried an ESD. The received set
// accumulates per deal keyed by the address read off the forms, and a prior sale
// of the same property reads the SAME address, so those forms merged straight
// in. applyExemptSellerRules then did exactly what it is written to do and put a
// regular sale on the exempt path: the TDS, SPQ, FHDS and earthquake report
// retired on the strength of a document signed years earlier.
//
// The visible symptom was the exempt flip. The dangerous one is quieter: the
// same merge credits a prior sale's TDS and SPQ as PRESENT, so had the current
// seller's copies not also been in that delivery, the intake would have reported
// nothing outstanding.
//
// The discriminator is the DATE SIGNED, read off the face of the form. NOT the
// revision stamp, because a prior-sale form can carry a revision that is still
// current. And NOT the seller name, because trusts, LLCs and "as Trustee"
// suffixes make name matching a coin flip on exactly the deals where this
// matters most - so the name is read and PRINTED for the human, never used as a
// gate.
//
// Three bands. The thresholds are FIRM POLICY rather than California law (another
// TC could answer this differently), so they belong in a settings store when one
// exists; Megan chose them 2026-09-17, off the deal above:
//
//   under 6 months    current; counted normally
//   6 to 12 months    counted, plus a VERIFY line asking a human to confirm it
//                     belongs to this sale
//   over 12 months    HISTORICAL (unless signed by this deal's own seller, as Keeva
//                     has it: then counted + VERIFY, 2026-12-16); quarantined. Never counted, never seen by
//                     reconcile or by the deterministic rules, and reported
//                     under its own heading so current versions can be asked for
//
// A FORM WITH NO READABLE DATE IS TREATED AS CURRENT. Quarantining on absent
// evidence would silently drop a real disclosure, and this file's history is
// explicit that the fix for a false positive is never a silent delete.
//
// The partition is RECOMPUTED from the stored dates on every run rather than
// stamped onto the record at ingest. One code path decides it, so a stamp cannot
// disagree with the dates it came from - and a record written before this existed
// simply reads as undated, which is why the repair for an already-polluted deal
// is to clear its state and re-send.
// ----------------------------------------------------------------------------
const HISTORICAL_AFTER_MONTHS = Number(process.env.DISCLOSURE_HISTORICAL_MONTHS || 12);
const QUERY_VINTAGE_AFTER_MONTHS = Number(process.env.DISCLOSURE_AGING_MONTHS || 6);

const MONTH_NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

// A signature date off the face of a form -> epoch ms, or null when it cannot be
// read with confidence. Deliberately strict: anything unrecognized comes back
// null (and so reads as current) rather than as a guess that could quarantine a
// live disclosure.
function parseSignedDate(s) {
  const str = String(s || '').trim();
  if (!str) return null;
  let y = 0, m = 0, d = 0, matched = false;
  let mt = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);                 // 2024-04-12
  if (mt) { y = +mt[1]; m = +mt[2]; d = +mt[3]; matched = true; }
  if (!matched) {
    mt = str.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);       // 4/12/2024, 4-12-24
    if (mt) { m = +mt[1]; d = +mt[2]; y = +mt[3]; matched = true; }
  }
  if (!matched) {
    mt = str.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/); // April 12, 2024
    if (mt) {
      const w = mt[1].toLowerCase();
      m = MONTH_NAMES[w.slice(0, 4)] || MONTH_NAMES[w.slice(0, 3)] || 0;
      d = +mt[2]; y = +mt[3]; matched = true;
    }
  }
  if (!matched || !m || !d || !y) return null;
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return null;
  const t = Date.UTC(y, m - 1, d);
  return Number.isFinite(t) ? t : null;
}

// Months between a signed date and now. Can be negative: a mistyped year reads as
// a date in the future, and that must never come out as "very old".
function monthsSince(ms, nowMs) {
  return (nowMs - ms) / (1000 * 60 * 60 * 24 * 30.4375);
}

// ----------------------------------------------------------------------------
// A SELLER WHO HAS NOTHING TO DO WITH THIS DEAL.
//
// The date was originally the ONLY gate, on the reasoning that trusts, LLCs and
// "as Trustee" suffixes make name matching a coin flip. 100 Example Dr E
// on 2026-09-17 disproved that: every current form read "Lindsay Mclain, Ryan
// Mclain" signed 8/12/2026, and the prior sale's ESD read "Wood Family Trust"
// with NO signature date on it at all. Nothing to compare on the one axis being
// checked, and a form naming a different family sailed through as current and
// put the deal back on the exempt path.
//
// The names were not a coin flip. They shared not one token. So the name IS a
// usable signal - not as a fuzzy similarity score, but as a test for sharing NO
// name token with the seller this delivery's own dated forms agree on.
//
// SURNAME OVERLAP, NOT EQUALITY. "Mclain Family Trust" against "Lindsay Mclain"
// shares "mclain" and must stay; that is the real pattern this was feared to
// break, sellers holding title in a trust and signing some forms as trustees.
// "Wood Family Trust" against "Lindsay Mclain, Ryan Mclain" shares nothing.
//
// THE BASELINE COMES FROM THE DELIVERY, never from a roster. The deal's seller is
// whoever the currently-dated forms name, so a package with nothing dated has no
// baseline and this check does nothing at all.
//
// A MISMATCHED NAME ALONE DOES NOT QUARANTINE. It quarantines only when the form
// ALSO has no readable date to defend itself. A form with a CURRENT date and a
// mismatched name is a different animal - an AVID whose signer is the listing
// agent, a co-trustee, a name read off the wrong line - and it goes to VERIFY for
// a human instead. A prior transaction's paperwork is old or undated; it does not
// usually carry this week's date.
// ----------------------------------------------------------------------------

// Words that identify no person. "trust" and "family" are the whole reason a
// trust name and its trustee's name look unrelated to a string comparison.
const NAME_STOPWORDS = new Set([
  'the', 'and', 'or', 'of', 'as', 'by', 'for', 'dated', 'date',
  'trust', 'trustee', 'trustees', 'family', 'living', 'revocable', 'irrevocable',
  'survivors', 'survivor', 'successor', 'co', 'llc', 'inc', 'incorporated', 'corp',
  'corporation', 'company', 'estate', 'executor', 'administrator', 'attorney',
  'fact', 'poa', 'etal', 'jr', 'sr', 'ii', 'iii', 'iv', 'mr', 'mrs', 'ms',
  'seller', 'sellers', 'transferor', 'owner', 'owners', 'husband', 'wife',
]);

function nameTokens(s) {
  const out = new Set();
  for (const raw of String(s || '').toLowerCase().split(/[^a-z]+/)) {
    const t = raw.trim();
    if (t.length < 3 || NAME_STOPWORDS.has(t)) continue;
    out.add(t);
  }
  return out;
}

// The seller this delivery's own currently-dated forms agree on. Frequency-weighted
// so one misread name cannot become the baseline everything else is judged against.
function dealSellerTokens(received, nowMs) {
  const counts = new Map();
  for (const f of (received || [])) {
    if (!f || !f.seller) continue;
    const t = parseSignedDate(f.signed);
    if (t == null) continue;                                  // undated forms cannot vote
    const months = monthsSince(t, nowMs);
    if (months < 0 || months > QUERY_VINTAGE_AFTER_MONTHS) continue;   // nor can old ones
    for (const tok of nameTokens(f.seller)) counts.set(tok, (counts.get(tok) || 0) + 1);
  }
  // A token has to appear on at least TWO dated forms to be the deal's seller.
  //
  // WHY, and it is not a tuning choice: with a one-form threshold a form votes for
  // the baseline it is then judged against, so it can never disagree with itself.
  // An AVID dated this month and signed by the listing agent put "whitfield" into
  // the baseline and then matched it, which is how a genuinely odd signer would go
  // unreported. Corroboration breaks the circularity.
  //
  // The cost is that a delivery with only one dated seller form yields an EMPTY
  // baseline and this check abstains entirely. That is the right direction to fail:
  // no corroboration, no verdict. The age test is unaffected and still applies.
  const keep = new Set();
  for (const [tok, n] of counts) if (n >= 2) keep.add(tok);
  return keep;
}

// true when the form names a seller and shares NO token with the deal's seller.
function isDifferentParty(form, dealTokens) {
  if (!dealTokens || !dealTokens.size) return false;          // no baseline, no opinion
  const mine = nameTokens(form && form.seller);
  if (!mine.size) return false;                               // no name, no opinion
  for (const t of mine) if (dealTokens.has(t)) return false;
  return true;
}

/**
 * THE SAME SELLER, A YEAR LATER, IS NOT A PREVIOUS SALE (Megan, 2026-12-16). A
 * listing that sat carries disclosures signed over 12 months ago by the seller
 * who is selling now. Age alone set the whole package aside and the email asked
 * for every form in it. `sellers` are the deal's sellers as Keeva holds them.
 * The match is on the SURNAME of any one name (the last word left once "living
 * trust", "trustee" and the like are dropped), never a shared first name. No
 * sellers known, or no match = the age rule stands.
 */
function surnames(s) {
  const out = new Set();
  for (const part of String(s || '').split(/[,;&()/]|\band\b/i)) {
    const t = [...nameTokens(part)];
    if (t.length) out.add(t[t.length - 1]);
  }
  return out;
}
function isDealSeller(form, sellers) {
  const deal = new Set((sellers || []).flatMap((n) => [...surnames(n)]));
  return [...surnames(form && form.seller)].some((t) => deal.has(t));
}

function vintageOf(form, nowMs, dealTokens, sellers) {
  const otherParty = isDifferentParty(form, dealTokens);
  const t = parseSignedDate(form && form.signed);

  // No date to judge by. The seller name is then the only evidence there is, and
  // a name belonging to another family is enough on its own.
  if (t == null) {
    return otherParty
      ? { band: 'historical', months: null, signed: '', reason: 'party' }
      : { band: 'current', months: null, signed: '', reason: 'none' };
  }

  const months = monthsSince(t, nowMs);
  if (months < 0) return { band: 'current', months: null, signed: '', reason: 'none' };  // misread year
  const signed = String(form.signed).trim();
  if (months > HISTORICAL_AFTER_MONTHS) {
    // This deal's own seller: counted, with a line asking whether it is still accurate.
    if (isDealSeller(form, sellers)) return { band: 'aging', months, signed, reason: 'same-seller' };
    return { band: 'historical', months, signed, reason: 'age' };
  }
  if (months > QUERY_VINTAGE_AFTER_MONTHS) return { band: 'aging', months, signed, reason: 'age' };
  // Current date, different name. Ambiguous rather than historical, so a person
  // decides: see the header on why this is not a quarantine.
  if (otherParty) return { band: 'aging', months, signed, reason: 'party' };
  return { band: 'current', months, signed, reason: 'none' };
}

// THE FORMS IN ONE BATCH THAT ARE ALL FROM AN EARLIER SALE, by age (2643 34th
// St, 2026-11-02: the sellers' own 2018 purchase disclosures were reviewed and
// their TDS's blank 220V location chased as this seller's). A form code whose
// every dated copy in the batch is over HISTORICAL_AFTER_MONTHS old; the review
// flags for it are that earlier sale's, never this one's. A batch that also
// holds a current or undated copy of the code keeps its flags.
/**
 * A PREVIOUS SALE'S PAGES, by document (plain facts, 2026-12-03): every form
 * identify reported with its pages whose own seller signature date makes it a
 * prior sale's copy (vintageOf). Those pages are never reviewed, even when the
 * current sale's copy of the same form is in the package too (a 2024 TDS next to
 * this year's: its blanks were asked as if they were this seller's). A form with
 * no pages reported changes nothing.
 */
function priorSalePages(forms, nowMs, sellers) {
  const out = new Map();
  // The same seller's old copy is reviewed only when no newer copy of that form came with it.
  const codeOf = (f) => String((f && f.code) || '').trim().toUpperCase();
  const newer = new Set((forms || []).filter((f) => f && vintageOf(f, nowMs, null).band !== 'historical').map(codeOf));
  for (const f of forms || []) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(String((f && f.pages) || ''));
    if (!m || !f.document) continue;
    if (vintageOf(f, nowMs, null, newer.has(codeOf(f)) ? [] : sellers).band !== 'historical') continue;
    const a = Number(m[1]); const b = Number(m[2] || m[1]);
    if (!(a >= 1) || b < a || b - a > 60) continue;
    const list = out.get(f.document) || [];
    for (let n = a; n <= b; n++) list.push(n);
    out.set(f.document, list);
  }
  return out;
}

function historicalFormCodes(forms, nowMs, sellers) {
  const old = new Set(), live = new Set();
  for (const f of forms || []) {
    const code = String((f && f.code) || '').trim().toUpperCase();
    if (!code) continue;
    const v = vintageOf(f, nowMs, null, sellers);
    (v.band === 'historical' ? old : live).add(code);
  }
  return new Set([...old].filter((c) => !live.has(c)));
}

// Split an accumulated received set into what counts for THIS deal and what
// belongs to an earlier transaction. `current` is what reconcile and every
// deterministic rule consume; `historical` is reported and never counted; `aging`
// is a subset of `current` that also earns a VERIFY line.
function partitionByVintage(received, nowMs, sellers) {
  const current = [], historical = [], aging = [];
  const dealTokens = dealSellerTokens(received, nowMs);
  for (const f of (received || [])) {
    if (!f) continue;
    const vintage = vintageOf(f, nowMs, dealTokens, sellers);
    if (vintage.band === 'historical') { historical.push({ ...f, vintage }); continue; }
    current.push(f);
    if (vintage.band === 'aging') aging.push({ ...f, vintage });
  }
  const { leases, prior } = splitLeasePaperwork(historical);
  return { current, historical: prior, aging, dealTokens, leases };
}

/** Forms signed together by the same seller, as one entry: { codes: 'TA, ESD', signed, seller }. */
function groupBySigning(forms) {
  const groups = new Map();
  for (const f of forms || []) {
    const signed = String(f.signed || '').trim();
    const seller = String(f.seller || '').trim();
    const key = `${signed}|${seller.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { names: [], signed, seller });
    groups.get(key).names.push(f.code || f.name || 'form');
  }
  return [...groups.values()].map((g) => ({ codes: g.names.join(', '), signed: g.signed, seller: g.seller }));
}

/*
  TENANT LEASE PAPERWORK IS NOT A PREVIOUS SALE (2026-10-29).
  A tenant-occupied sale ships the leases and their attachments: signed years
  ago, sometimes by the owners under a slightly different name. They read as
  "historical" by age or party, and the email told the agent "some of the
  documents sent appear to be from a previous sale". Only among what would
  ALREADY be set aside: a lease form with a current date is untouched, and a
  sale form (TOPA, a current WHSD) never moves. The shared notices (WHSD, CMD,
  DBD, LPD) count as lease paperwork only when signed within 45 days of a lease
  document. Not counted toward this sale either way; never mentioned to the agent.
*/
const LEASE_CODES = new Set(['LR', 'LRM', 'RCJC', 'KLA', 'BBD', 'TFHD', 'TEC', 'LRA', 'MMR']);
const LEASE_SHARED_CODES = new Set(['WHSD', 'CMD', 'DBD', 'LPD']);
const RX_LEASE_NAME = /\b(?:lease|rental\s+agreement|tenant\s+estoppel|estoppel\s+certificate|bed\s*bug|rent\s+cap|just\s+cause|month[-\s]to[-\s]month|tenant\s+flood)\b/i;
function isLeaseDocument(f) {
  const code = String((f && f.code) || '').toUpperCase();
  if (code === 'TOPA') return false;
  return LEASE_CODES.has(code) || RX_LEASE_NAME.test(String((f && f.name) || ''));
}
function splitLeasePaperwork(historical) {
  const leaseDays = historical.filter(isLeaseDocument).map((f) => parseSignedDate(f.signed)).filter((t) => t != null);
  const nearLease = (f) => {
    const t = parseSignedDate(f.signed);
    return t != null && leaseDays.some((d) => Math.abs(d - t) <= 45 * 86400000);
  };
  const leases = [], prior = [];
  for (const f of historical) {
    const code = String(f.code || '').toUpperCase();
    if (isLeaseDocument(f) || (LEASE_SHARED_CODES.has(code) && nearLease(f))) leases.push(f);
    else prior.push(f);
  }
  return { leases, prior };
}

// "ESD Exempt Seller Disclosure, signed 4/12/2024, seller John Smith Family Trust"
function vintageLabel(f) {
  const title = [f.code, f.name].filter(Boolean).join(' ') || 'unidentified form';
  const who = String(f.seller || '').trim();
  const when = (f.vintage && f.vintage.signed) || '';
  const why = (f.vintage && f.vintage.reason) === 'party' && !when
    ? ', no signature date on it'
    : '';
  return `${title}${when ? `, signed ${when}` : ''}${who ? `, seller ${who}` : ''}${why}`;
}

// ----------------------------------------------------------------------------
// ONE EMAIL, ONE DRAFT.
//
// 2026-09-17, same delivery as above: the email had disclosures attached AND a
// Dropbox link to more. Two Zaps were watching the same Gmail label, one for
// attachments and one for links, and each ran the whole cycle and fired its own
// callback. Two Gmail drafts, both replies in the same thread - and the desktop
// Gmail UI shows only one of those, so the second was reachable only from the
// phone app.
//
// The primary fix is upstream and needs no code: ONE Zap posts the attachments
// and the body links into one batchId and calls finalize once. That is what the
// accumulate/finalize modes were built for - see the handler's note about "the
// body-Drive-links POST when an email has only attachments".
//
// This is the guarantee underneath that wiring, so a duplicated or re-run
// workflow cannot produce a second draft on its own.
//
// LAST CLAIM WINS, AFTER A SHORT HOLD. Every run about to call back stamps a
// claim for its Gmail thread, waits, then re-reads it; a run that finds a newer
// claim stops without reconciling. Standing down is safe BECAUSE the accumulated
// received set is merged into the deal's record before this point, so the run
// that does call back holds strictly more than the one that yielded. The hold
// itself is free - no model call happens during it - and the yielding run skips
// the reconcile entirely, so it also costs less than it used to.
//
// Scoped to the Gmail thread id. Without one there is nothing to coordinate on
// and the call proceeds immediately, which keeps every caller that does not pass
// a thread id behaving exactly as before.
//
// The hold is TRIMMED against this invocation's remaining time. A heavy packet
// can spend ten minutes in identify and review before reaching here, and a
// 15-minute function that times out mid-hold produces NO draft, which is far
// worse than two.
//
// NOT applied to the error callback in the handler. Claims are last-wins, so an
// erroring run that happened to claim last would suppress a good result. An
// error draft is rare and is the only signal a delivery failed, so it always
// goes out.
// ----------------------------------------------------------------------------
const CALLBACK_HOLD_MS = Number(process.env.DISCLOSURE_CALLBACK_HOLD_MS || 120000);
// Netlify caps a background function at 15 minutes. Keep this much back for the
// reconcile call and the callback that follow the hold.
const CALLBACK_HOLD_RESERVE_MS = 3 * 60 * 1000;
const FUNCTION_BUDGET_MS = 14 * 60 * 1000;

// Set at handler entry so the hold can tell how much of the invocation is left.
let invocationStartedAt = 0;

async function claimCallbackSlot(threadId, address) {
  const thread = String(threadId || '').trim();
  if (!thread || CALLBACK_HOLD_MS <= 0) return true;

  const elapsed = invocationStartedAt ? Date.now() - invocationStartedAt : 0;
  const hold = Math.min(CALLBACK_HOLD_MS, FUNCTION_BUDGET_MS - elapsed - CALLBACK_HOLD_RESERVE_MS);
  if (hold <= 0) {
    console.warn(`[disclosure-intake] ${address}: ${Math.round(elapsed / 1000)}s already spent, no room to hold `
      + 'for another source on this email - calling back now. If a second source posts separately, '
      + 'this email can still produce two drafts.');
    return true;
  }

  const token = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const key = `cb:${thread}`;
  try {
    const store = getStore(blobsConfig(STATE_STORE));
    await store.setJSON(key, { token, address, at: Date.now() });
    console.log(`[disclosure-intake] ${address}: callback claim ${token} on thread ${thread}, `
      + `holding ${Math.round(hold / 1000)}s for any other source on this email`);
    await sleep(hold);
    const now = await store.get(key, { type: 'json' });
    if (now && now.token && now.token !== token) {
      console.log(`[disclosure-intake] ${address}: standing down - a later source (${now.token}) claimed `
        + 'this thread and will send the single draft, with everything this run accumulated');
      return false;
    }
    return true;
  } catch (err) {
    // A claim we cannot read or write must never cost a draft.
    console.warn(`[disclosure-intake] callback claim failed (non-fatal, proceeding): ${err.message}`);
    return true;
  }
}

console.log('[disclosure-intake] module fully loaded, handler ready');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function blobsConfig(name) {
  return { name, siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_BLOBS_TOKEN };
}

// Address -> stable key. Lowercase, drop punctuation, collapse whitespace, and
// trim a trailing unit so "100 Example Ave, Alhambra CA 91801" lines up across
// emails that format it slightly differently.
function normalizeAddress(addr) {
  return String(addr || '')
    .toLowerCase()
    .replace(/[.,#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Tolerant address match: exact normalized, else same street number + 5-digit
// zip (so "100 Example Ave" and "100 Example Avenue... 91801" line up).
function addrTokens(addr) {
  const n = normalizeAddress(addr);
  return { n, num: (n.match(/^\d+/) || [''])[0], zip: (n.match(/\b(\d{5})\b/) || [, ''])[1] };
}
function addrMatch(a, b) {
  const x = addrTokens(a), y = addrTokens(b);
  if (x.n && x.n === y.n) return true;
  if (x.num && x.zip && x.num === y.num && x.zip === y.zip) return true;
  return false;
}

// Minimal CSV parser — handles quoted cells containing commas and newlines
// (the required-docs cell will be a quoted multi-item list).
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Look up a deal's required-docs list by address from the published master sheet.
// Pull a Google Doc's live text via its no-auth export endpoint (same style as the CSV fetch).
// The compliance Docs are link-viewable, so this needs no service account. Returns '' on failure
// so the caller falls back to the frozen sheet list.
function extractDocId(url) {
  const m = String(url || '').match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : '';
}
async function fetchGoogleDocText(docUrl) {
  const id = extractDocId(docUrl);
  if (!id) return '';
  try {
    const res = await fetch(`https://docs.google.com/document/d/${id}/export?format=txt`);
    if (!res.ok) { console.warn(`[disclosure-intake] compliance doc export ${res.status} for ${id}`); return ''; }
    return String(await res.text()).replace(/^﻿/, '').trim();   // strip UTF-8 BOM
  } catch (err) {
    console.warn(`[disclosure-intake] compliance doc fetch failed (${id}): ${err.message}`);
    return '';
  }
}

// The compliance Doc is split into BROKER OPENING / DISCLOSURES / CLOSING sections; reconcile only
// wants the DISCLOSURES list (what the frozen sheet column held). Slice that section and strip the
// bullet glyphs. If the "DISCLOSURES" marker isn't found, return the whole doc — reconcile already
// filters non-disclosure items, so this stays safe if the template ever changes.
function disclosuresSection(text) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*DISCLOSURES\s*:?\s*$/i.test(l));
  if (start < 0) return String(text || '').trim();
  const items = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*CLOSING PACKAGE ITEMS/i.test(lines[i])) break;
    const cleaned = lines[i].replace(/^\s*[-*•]\s*/, '').trim();
    if (cleaned) items.push(cleaned);
  }
  return items.join('\n');
}

async function fetchAuditListByAddress(address) {
  if (!AUDIT_LIST_CSV_URL) return '';
  try {
    const res = await fetch(AUDIT_LIST_CSV_URL);
    if (!res.ok) { console.warn(`[disclosure-intake] audit-list sheet fetch ${res.status}`); return ''; }
    const rows = parseCsv(await res.text());
    if (rows.length < 2) return '';
    const header = rows[0].map((h) => String(h).toLowerCase().trim());
    let addrCol = header.findIndex((h) => h.includes('address'));
    let listCol = header.findIndex((h) => /disclos|required/.test(h));
    // The LIVE compliance-list Google Doc URL (column F, "Compliance Audit List URL"). Match on
    // 'compliance' + url/link so it never collides with the empty "Compliance Documents" column.
    const docUrlCol = header.findIndex((h) => h.includes('compliance') && (h.includes('url') || h.includes('link')));
    if (addrCol < 0) addrCol = 0;
    if (listCol < 0) listCol = 1;
    // If the same address appears more than once (e.g. a cancelled deal + a re-opened one), prefer
    // the LAST non-empty value per field — rows are appended, so newest wins.
    let frozen = '', docUrl = '';
    for (const r of rows.slice(1)) {
      if (!addrMatch(r[addrCol] || '', address)) continue;
      const v = String(r[listCol] || '').trim();
      const u = docUrlCol >= 0 ? String(r[docUrlCol] || '').trim() : '';
      if (v) frozen = v;
      if (u) docUrl = u;
    }
    // Prefer the LIVE compliance Doc. The team erases a line the moment that doc is received (through
    // ANY channel), so the Doc's current text is the true outstanding list. The frozen sheet column
    // is the escrow-open snapshot and re-requests anything received off-pipeline (e.g. the MCA), so
    // it is only a fallback when there is no Doc URL or the Doc cannot be read.
    if (docUrl) {
      const live = await fetchGoogleDocText(docUrl);
      if (live) {
        const section = disclosuresSection(live);
        const listText = section || live;   // if every disclosure line was erased, fall back to the whole doc (never empty)
        console.log(`[disclosure-intake] using LIVE compliance doc for "${address}" (${listText.length} chars, ${section ? 'DISCLOSURES section' : 'whole doc'})`);
        return listText;
      }
      console.warn(`[disclosure-intake] live compliance doc unreadable for "${address}"; using frozen sheet list`);
    }
    if (frozen) return frozen;
    console.warn(`[disclosure-intake] no audit-list row matched "${address}"`);
    return '';
  } catch (err) {
    console.warn(`[disclosure-intake] audit-list lookup failed: ${err.message}`);
    return '';
  }
}

// Deal context (Year Built, HOA, high fire hazard zone) from the master sheet —
// facts the disclosure package may not contain (sourced from MLS/PP) that we
// cross-check answers against.
//
// High fire hazard is here so the SPQ brush-clearance answer (17F/17G by revision)
// is checked on its own, independent of whether the compliance list happens to
// carry a matching verify line. Relying on that list meant a fire-zone property
// whose list was generated before the list generator was fixed had NOTHING
// checking 17G, and a No sailed through in silence.
async function fetchDealContext(address) {
  const empty = { yearBuilt: null, hasHoa: null, highFireHazard: null };
  if (!AUDIT_LIST_CSV_URL || !address) return empty;
  try {
    const res = await fetch(AUDIT_LIST_CSV_URL);
    if (!res.ok) return empty;
    const rows = parseCsv(await res.text());
    if (rows.length < 2) return empty;
    const header = rows[0].map((h) => String(h).toLowerCase().trim());
    let addrCol = header.findIndex((h) => h.includes('address'));
    const yearCol = header.findIndex((h) => /year\s*built|yr\s*built|\byear\b/.test(h));
    const hoaCol = header.findIndex((h) => /\bhoa\b|common\s*interest/.test(h));
    const fireCol = header.findIndex((h) => /high\s*fire|fire\s*hazard|fire\s*zone|fhsz/.test(h));
    if (fireCol < 0) console.warn('[disclosure-intake] master sheet has no high-fire-hazard column — SPQ brush-clearance cross-check is inactive');
    if (addrCol < 0) addrCol = 0;
    // Last matching row wins (newest after a re-open).
    let ctx = empty;
    for (const r of rows.slice(1)) {
      if (!addrMatch(r[addrCol] || '', address)) continue;
      const ym = yearCol >= 0 ? String(r[yearCol] || '').match(/\b(1[89]\d{2}|20\d{2})\b/) : null;
      const hoaRaw = hoaCol >= 0 ? String(r[hoaCol] || '').trim().toLowerCase() : '';
      const fireRaw = fireCol >= 0 ? String(r[fireCol] || '').trim().toLowerCase() : '';
      ctx = {
        yearBuilt: ym ? parseInt(ym[1], 10) : null,
        hasHoa: hoaRaw ? /^y|true|1/.test(hoaRaw) : null,
        // "Very high" counts as well as "high": Civil Code and C.A.R. Form FHDS both
        // scope their requirements to a "high OR VERY HIGH fire hazard severity zone",
        // so "high" is matched unanchored to catch "very high" too.
        highFireHazard: fireRaw ? /^y|true|1|high/.test(fireRaw) : null,
      };
    }
    return ctx;
  } catch (err) {
    console.warn(`[disclosure-intake] deal-context lookup failed: ${err.message}`);
    return empty;
  }
}

// ----------------------------------------------------------------------------
// Form-version currency. CAR forms stamp a revision date ("Revised MM/YY"); the
// listing side sometimes sends an outdated version. We read each received form's
// printed revision and flag any that are OLDER than the current version listed in
// the "Current Form Versions" sheet.
// ----------------------------------------------------------------------------

// Parse a revision like "6/26", "Revised 6/26", "10/2024" -> a comparable number
// (year*12 + month). 2-digit years are read as 20YY. Returns null if unparseable.
function revToNum(s) {
  const m = String(s || '').match(/(\d{1,2})\s*\/\s*(\d{2,4})/);
  if (!m) return null;
  const month = parseInt(m[1], 10);
  let year = parseInt(m[2], 10);
  if (year < 100) year += 2000;
  if (month < 1 || month > 12) return null;
  return year * 12 + month;
}
function revLabel(s) {
  const m = String(s || '').match(/(\d{1,2})\s*\/\s*(\d{2,4})/);
  if (!m) return String(s || '').trim();
  let year = m[2]; if (year.length === 4) year = year.slice(2);
  return `${parseInt(m[1], 10)}/${year}`;
}

// Read the current-versions sheet into [{ key, version }] (key = a form code or a
// distinctive name fragment, e.g. "SPQ" or "Orange County Local Area").
async function fetchFormVersions() {
  if (!FORM_VERSIONS_CSV_URL) return [];
  try {
    const res = await fetch(FORM_VERSIONS_CSV_URL);
    if (!res.ok) { console.warn(`[disclosure-intake] form-versions sheet fetch ${res.status}`); return []; }
    const rows = parseCsv(await res.text());
    if (rows.length < 2) return [];
    const header = rows[0].map((h) => String(h).toLowerCase().trim());
    let keyCol = header.findIndex((h) => /form|code|name/.test(h));
    let verCol = header.findIndex((h) => /version|revision|current|date/.test(h));
    if (keyCol < 0) keyCol = 0;
    if (verCol < 0) verCol = 1;
    return rows.slice(1)
      .map((r) => ({ key: String(r[keyCol] || '').trim(), version: String(r[verCol] || '').trim() }))
      .filter((e) => e.key && e.version && revToNum(e.version) != null);
  } catch (err) {
    console.warn(`[disclosure-intake] form-versions lookup failed: ${err.message}`);
    return [];
  }
}

const vnorm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Does a received form match a versions-sheet key? Whole-key match against the
// form's code+name (word-bounded), so short codes like "SA" don't match "SBSA".
//
// A CODE ON THE SHEET MATCHES ONLY THAT CODE (2026-11-02): "SPQ"
// was found inside "Text Overflow Addendum No. 1 (to SPQ)", so the addendum's
// own 6/23 revision was reported as an outdated SPQ (current 6/26). A form
// with a code is compared by code; a long key ("Orange County Local Area") is
// still matched inside the name.
function formMatchesKey(form, key) {
  const k = vnorm(key);
  if (!k) return false;
  const isCode = !/\s/.test(k) && k.length <= 8;
  const code = vnorm(form.code);
  if (isCode && code) return code === k;
  const hay = vnorm(`${form.code || ''} ${form.name || ''}`);
  return new RegExp('\\b' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(hay);
}

// Compare each received form's revision to the current versions; return outdated.
function findOutdatedForms(received, versions) {
  const out = [];
  for (const f of (received || [])) {
    const got = revToNum(f.revision);
    if (got == null) continue; // no readable revision on the received form
    const entry = (versions || []).find((v) => formMatchesKey(f, v.key));
    if (!entry) continue; // no current-version reference for this form
    const cur = revToNum(entry.version);
    if (cur != null && got < cur) {
      out.push({ name: f.name || f.code || entry.key, received: revLabel(f.revision), current: revLabel(entry.version) });
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// ZIP support. Zapier's "Upload File" step bundles all the email's attachments
// into ONE .zip on Drive, so a single document URL can actually be 22 PDFs — and
// agents often attach their own zip of disclosures inside that, so the real
// documents can sit one or more levels down. Detection, extraction and the
// recursive walk live in lib/unzip.js and are shared with compliance-check.
// ----------------------------------------------------------------------------
const { onePerQuestion, writeAsks } = require('./lib/agent-voice');
const { composeEmail, SIGN_OFF: EMAIL_SIGN_OFF } = require('./lib/email-triage');
const { PDF_MAGIC, looksZip, hasCentralDirectory, collectPdfs, summarizeCollect } = require('./lib/unzip');

// Filenames we never want to send to the model (big non-disclosure reports +
// invoices). Mirrors the Zapier Code-step BLOCK list, plus invoice.
// ACCOUNT RECORDS AND CORRESPONDENCE, added 2026-09-15 off the 1428 El Paso
// ledger. A whole-folder share link put ten PDFs into one identify request at
// $1.31 — the most expensive call of the run — and "Tesla Lease Purchase
// Inquiry.pdf" and "Tesla Lease Statement.pdf" were in it. A lease billing
// statement and a buy-out inquiry are account records, not disclosures. The
// solar LEASE and its amendment are disclosable and are deliberately NOT
// matched here.
//
// DELIBERATELY NARROW. "statement" on its own is unusable: it appears in
// "Real Estate Transfer Disclosure STATEMENT" (the TDS), "Residential
// Earthquake Risk Disclosure Statement" and "Water Heater and Smoke Detector
// Statement of Compliance". So it is only matched as "lease statement".
const RECORD_NAME = /(\binquir(?:y|ies)\b|lease\s*statement|\bbilling\s*statement\b|\bstatement\s*of\s*account\b)/i;

const BLOCK_NAME = /(previous\s*home\s*inspection|home\s*inspection|inspection\s*report|\binspection\b|termite|wood\s*destroying|sewer|\broof\b|chimney|\bpool\b|\bspa\b|hvac|geolog|\bsoils?\b|\bsurvey\b|appraisal|invoice|\bphotos?\b)/i;

// Informational booklets. These are pure boilerplate: IDENTIFY_PROMPT explicitly
// tells the model the booklet itself is NOT a receipt and must not be counted, and
// CLASSIFY_PROMPT excludes booklet pages from the Q&A pass. So every page of one is
// input tokens spent to be ignored — a single 200-page guide can dominate the whole
// run's cost. The signed RECEIPT for a booklet is a real audit item and is rescued
// by NEVER_BLOCK below.
const BOOKLET_NAME = /(homeowner'?s?\s*guide|environmental\s*hazards?|earthquake\s*safety|combined\s*hazards?\s*book|protect\s*your\s*family|lead[-\s]*based\s*paint\s*pamphlet|\bbooklet\b|\bpamphlet\b)/i;

// Names that must NEVER be blocked, even when they match a pattern above. The
// override wins over BLOCK_NAME and BOOKLET_NAME.
//   - AVID = Agent Visual Inspection Disclosure; BIA/BIW = Buyer's Inspection
//     Advisory/Waiver — disclosure forms whose names contain "inspection".
//   - receipt / acknowledgment — the booklet RECEIPT is a presence check on the
//     audit list. "Receipt for Links to Booklets" matches BOOKLET_NAME and must
//     still reach the model.
// - "6 of 6" / "signature": the booklet's signature page (100 Example Ave,
//     2026-10-23: "6 of 6 - Homeowner's Guide - Signature.pdf" was skipped as
//     the booklet, so the Earthquake Booklet Receipt was chased while it sat
//     in the email).
//   - a FORM sent under the booklet's name (8855 St. Ives Drive, 2026-11-05:
//     "Homeowner's Guide to Earthquake Safety (form).pdf" was the Residential
//     Earthquake Risk Disclosure Statement, skipped unread, then asked for).
// A file NAMED for the TDS or SPQ is always read, whatever else its name says
// (2026-11-30: "SPQ, TDS and Seller Invoices.pdf" was skipped
// whole for "invoice", so the seller's answers were never reviewed).
const NEVER_BLOCK = /(\btds\b|\bspq\b|transfer\s*disclosure|property\s*questionnaire|\bavid\b|agent\s*visual\s*inspection|buyer'?s?\s*inspection\s*(advisory|waiver)|inspection\s*(advisory|waiver)|\bbia\b|\bbiw\b|receipt|acknowledg|signature|\b6\s*(?:_|-)?\s*of\s*(?:_|-)?\s*6\b|\(\s*form\s*\)|risk\s*disclosure|disclosure\s*statement)/i;

/** The real booklets run 40+ pages; a booklet-named file this short is a form or receipt, and is read. */
const BOOKLET_MAX_FORM_PAGES = 4;

/*
  A FILE SKIPPED FOR ITS NAME IS LOOKED INSIDE FIRST, FOR FREE (Megan,
  2026-11-30, after a past deal's "SPQ, TDS and Seller Invoices.pdf"). The
  name rule had been fooled three times (a past deal's "6 of 6 - Signature",
  St. Ives' "(form)", Sullivan's "Invoices"). Its pages' TEXT LAYER is read
  here, on this server, with no model call; a seller disclosure form's title
  on any page means the file is read after all. A file with no readable text
  is skipped as before.
*/
const DISCLOSURE_FORM_TITLE = /(real\s*estate\s*transfer\s*disclosure\s*statement|seller\s*property\s*questionnaire|agent\s*visual\s*inspection\s*disclosure|natural\s*hazard\s*disclosure\s*statement|water\s*heater\s*(?:and|&)\s*smoke\s*detector|lead[-\s]*based\s*paint\s*(?:and|&)\s*lead[-\s]*based\s*paint\s*hazards\s*disclosure|\b(?:TDS|SPQ|AVID|FHDS|WCMD|WHSD|SFLS|LPD)\s+(?:REVISED|PAGE)\b)/i;
async function holdsDisclosureForm(buf) {
  const pages = await pdfPageTexts(buf).catch(() => []);
  return pages.some((p) => DISCLOSURE_FORM_TITLE.test(p.text || ''));
}

function isBlockedName(name, pages) {
  const n = name || '';
  if (NEVER_BLOCK.test(n)) return false;
  if (BLOCK_NAME.test(n) || RECORD_NAME.test(n)) return true;
  // Named like a booklet: blocked only when it is booklet-length (or the length is unknown).
  return BOOKLET_NAME.test(n) && !(pages > 0 && pages <= BOOKLET_MAX_FORM_PAGES);
}

// Diagnostic: short, log-safe description of what we actually fetched.
function describeBuffer(buf, contentType) {
  const head = buf.subarray(0, 16);
  const ascii = head.toString('latin1').replace(/[^\x20-\x7e]/g, '.');
  return `content-type=${contentType || 'n/a'} len=${buf.length} head="${ascii}" hex=${head.toString('hex')}`;
}

function isHtml(buf, contentType) {
  if (/text\/html/i.test(contentType || '')) return true;
  const head = buf.subarray(0, 256).toString('latin1').trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<?xml') || head.startsWith('<');
}

// Google Drive "uc?export=download" returns an HTML interstitial (instead of the
// file) for anything it can't virus-scan, typically > ~25MB. The real file lives
// behind a confirm token on drive.usercontent.google.com. Build that URL so we can
// refetch the actual bytes.
function driveConfirmUrl(html, originalUrl) {
  const id = (originalUrl.match(/[?&]id=([A-Za-z0-9_-]+)/) || [])[1];
  if (!id) return '';
  const confirm = (html.match(/name="confirm"\s+value="([^"]+)"/i) || html.match(/[?&]confirm=([0-9A-Za-z_-]+)/) || [, 't'])[1];
  const uuid = (html.match(/name="uuid"\s+value="([^"]+)"/i) || [])[1];
  let u = `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=${confirm || 't'}`;
  if (uuid) u += `&uuid=${uuid}`;
  return u;
}

// Dropbox share links: dl=0 serves the HTML PREVIEW page, which is useless to us.
// dl=1 serves the file, and for a shared FOLDER (/scl/fo/) it serves the WHOLE
// folder as a zip, subfolders included — which collectPdfs already handles.
//
// The Zap that extracts these links rewrites dl=1 itself, so this is a backstop:
// it also covers a link pasted into a payload by hand, or a future caller that
// forwards the URL verbatim. Cheap, and the failure it prevents is silent (an
// HTML page fetched, found not to be a PDF, and skipped).
function dropboxDirectUrl(url) {
  if (!/dropbox\.com\/(?:scl\/fo|sh|s)\//i.test(url)) return url;
  let u = url.replace(/([?&])dl=0\b/i, '$1dl=1');
  if (!/[?&]dl=1\b/i.test(u)) u += (u.indexOf('?') >= 0 ? '&' : '?') + 'dl=1';
  return u;
}

// Fetch a URL to a Buffer, transparently resolving the Google Drive scan-warning
// interstitial and rewriting Dropbox preview links. Returns { buf, contentType }
// or null.
async function fetchToBuffer(url, name) {
  const direct = dropboxDirectUrl(url);
  if (direct !== url) console.log(`[disclosure-intake] ${name}: rewrote Dropbox share link to dl=1 (serves the folder as a zip)`);
  let res = await fetch(direct);
  if (!res.ok) { console.warn(`[disclosure-intake] could not fetch ${name} (${res.status})`); return null; }
  let contentType = res.headers.get('content-type') || '';
  // Refuse an oversized body BEFORE buffering it. Without this the function dies
  // on an out-of-memory with no log line explaining why, which is the worst way
  // for this to fail: the delivery looks like it silently vanished.
  const declared = parseInt(res.headers.get('content-length') || '0', 10);
  const ceiling = /zip/i.test(contentType) ? MAX_FETCH_ZIP_BYTES : MAX_FETCH_BYTES;
  if (declared > ceiling) {
    console.warn(`[disclosure-intake] ${name}: refusing a ${(declared / 1048576).toFixed(0)}MB download `
      + `(ceiling ${(ceiling / 1048576).toFixed(0)}MB). If this is a whole-folder share link, `
      + 'ask the listing side for the disclosures folder on its own.');
    return null;
  }
  let buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > ceiling) {
    console.warn(`[disclosure-intake] ${name}: downloaded ${(buf.length / 1048576).toFixed(0)}MB, over the `
      + `${(ceiling / 1048576).toFixed(0)}MB ceiling (no content-length was declared), skipping`);
    return null;
  }
  if (/google\.com/i.test(direct) && isHtml(buf, contentType)) {
    const real = driveConfirmUrl(buf.toString('latin1'), direct);
    if (real) {
      console.log(`[disclosure-intake] ${name}: got Drive interstitial, refetching via confirm URL`);
      const res2 = await fetch(real);
      if (res2.ok) { contentType = res2.headers.get('content-type') || ''; buf = Buffer.from(await res2.arrayBuffer()); }
      else console.warn(`[disclosure-intake] ${name}: confirm refetch failed (${res2.status})`);
    }
  }
  return { buf, contentType };
}

// ----------------------------------------------------------------------------
// Load each document as base64. Accepts { base64 } directly, or { url } to fetch.
// A .zip is expanded into the disclosure PDFs inside it. Anything that is neither
// a valid zip nor a valid PDF is logged and skipped — never handed to Claude.
//
// `report` (optional array): every file NOT loaded is pushed as { name, reason },
// and each archive as { name, reason, info: true } with its summary. The job
// pipeline (lib/intake-job.js) shows these to Megan, so a skipped file is never
// silent. Callers that pass nothing behave exactly as before.
// ----------------------------------------------------------------------------
async function loadDocuments(documents, report = null) {
  const out = [];
  // A skipped file's bytes ride along NON-ENUMERABLY (never serialised into a
  // record or payload), so the job can still file it for the buyer package:
  // A past deal (2026-10-23) skipped two home inspections and a
  // termite report by name and kept no copy, so Megan had to fetch them.
  const skip = (name, reason, info = false, buf = null) => {
    if (!Array.isArray(report)) return;
    const r = info ? { name, reason, info: true } : { name, reason };
    if (buf) Object.defineProperty(r, 'bytes', { value: buf, enumerable: false });
    report.push(r);
  };
  for (const d of (documents || [])) {
    if (!d) continue;
    const name = d.name || d.filename || 'document.pdf';
    try {
      let buf = null;
      let contentType = '';
      if (d.base64) {
        buf = Buffer.from(d.base64, 'base64');
      } else if (d.url) {
        const fetched = await fetchToBuffer(d.url, name);
        if (!fetched) { skip(name, 'could not be downloaded (link failed, or over the size ceiling)'); continue; }
        buf = fetched.buf; contentType = fetched.contentType;
      } else {
        skip(name, 'no file content or link');
        continue;
      }

      // ZIP: expand into the PDFs inside, filtering blocked/non-PDF entries.
      if (looksZip(buf, name, contentType)) {
        // Validity is now checked by LOCATING the central directory, not by
        // inflating the archive and discarding the result. That probe was a second
        // full decompression on top of collectPdfs's — ~220MB of inflated data
        // nobody reads, on a 105MB Dropbox folder zip.
        const readable = hasCentralDirectory(buf);
        if (!readable) {
          console.warn(`[disclosure-intake] could not unzip ${name}: no end-of-central-directory record | ${describeBuffer(buf, contentType)}`);
          // Not a real zip. If the bytes are actually a PDF (e.g. a single PDF mis-named
          // attachments.zip), fall through to single-document handling below; otherwise
          // skip (likely an HTML interstitial / permission page).
          if (!(buf.length >= 4 && buf.subarray(0, 4).equals(PDF_MAGIC))) { skip(name, 'unreadable archive (not a real zip or PDF)'); continue; }
        }
        if (readable) {
          // Recursive: a nested .zip is expanded, not discarded. Agents routinely
          // attach their own disclosure zip to the email Zapier already zipped,
          // so the PDFs commonly live one level down from here.
          const result = collectPdfs(buf, name, {
            maxDocBytes: MAX_DOC_BYTES,
            isBlocked: isBlockedName,
            // A hard ceiling on cumulative INFLATED bytes, enforced from the zip
            // index before each entry is decompressed. The library default is
            // 400MB, which is more than this function's memory headroom: it
            // already peaks near 600MB doing the actual work. A whole-folder
            // Dropbox share is 105MB compressed and mostly photo-heavy buyer
            // reports, so this stops well short of them while leaving room for
            // every real disclosure (a full combined packet measures ~13MB).
            maxTotalBytes: MAX_UNZIP_TOTAL_BYTES,
            // Whole-folder share links (a Dropbox /scl/fo/ zip) carry the deal's
            // ENTIRE folder: Buyer Reports, Receipts, Prelim and Permits. Those
            // are not seller disclosures and they are where the bulk sits. Files
            // named like an explanation, addendum or a C.A.R. form override the
            // folder, because a seller explanation is routinely filed in whatever
            // folder the agent had open. See lib/unzip.js.
            excludeNonDisclosureFolders: true,
          });
          for (const k of result.kept) out.push({ name: k.name, base64: k.data.toString('base64') });
          console.log(`[disclosure-intake] unzipped ${name}: ${summarizeCollect(result, name)}`);
          skip(name, `archive: ${summarizeCollect(result, name)}`, true);
          continue;
        }
        // entries === null and bytes are a PDF: fall through to single-document handling.
      }

      // Single document: only forward it if the BYTES are actually a PDF (don't trust
      // the filename — a fetched HTML error/interstitial page would slip through).
      if (!(buf.length >= 4 && buf.subarray(0, 4).equals(PDF_MAGIC))) {
        console.warn(`[disclosure-intake] ${name} is not a PDF or zip, skipping | ${describeBuffer(buf, contentType)}`);
        skip(name, 'not a PDF or zip');
        continue;
      }
      // Non-disclosure reports and informational booklets are worthless to every
      // downstream pass and are the single biggest driver of input-token cost. The
      // zip branch above has always filtered them; the single-attachment path did
      // not, so anything emailed as a loose attachment (the common case) bypassed
      // the blocklist entirely and was billed in full.
      if (isBlockedName(name, BOOKLET_NAME.test(name) ? await pdfPageCount(buf).catch(() => 0) : 0) && !(await holdsDisclosureForm(buf))) { console.log(`[disclosure-intake] ${name} blocked (non-disclosure), skipping`); skip(name, 'not reviewed by rule (booklet, report or record, by its file name)', false, buf); continue; }
      if (buf.length > MAX_DOC_BYTES) { console.warn(`[disclosure-intake] ${name} too large (${buf.length}B), skipping`); skip(name, `too large to review (${Math.round(buf.length / 1048576)}MB)`, false, buf); continue; }
      out.push({ name, base64: buf.toString('base64') });
    } catch (err) {
      console.warn(`[disclosure-intake] failed to load ${name}: ${err.message}`);
      skip(name, `failed to load: ${err.message}`);
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// Anthropic call (Opus 4.8, adaptive thinking). content is the message content
// array. Returns the joined text. Retries on 429/529.
// ----------------------------------------------------------------------------
// Usage-sheet Note for a doc-bearing call: which step, and exactly which documents
// (with sizes) rode along. Without this a costly row in the sheet is anonymous and
// tracking it back to a property means digging through function logs.
function docsNote(step, docs) {
  const parts = (docs || []).map((d) => {
    const kb = Math.round(((d.base64 || '').length * 0.75) / 1024);
    return `${d.name} (${kb}KB)`;
  });
  return `${step} | ${parts.length} doc(s): ${parts.join('; ')}`;
}

// Streams via the shared lib/claude transport (survives long generations, retries
// thrown network errors). opts.effort right-sizes the reasoning budget PER CALL
// (default 'high'): identify and answer-review stay 'high'; the mechanical classify
// page-selection and reconcile matching pass 'medium' to trim thinking-token cost
// with no effect on the seller-answer reading.
function callClaude(content, maxTokens, note = '', opts = {}) {
  return callClaudeShared({
    fn: 'disclosure-intake',
    model: MODEL,
    content,
    maxTokens: maxTokens || 16000,
    effort: opts.effort || 'high',
    note,
  });
}

function parseJson(raw) {
  let t = (raw || '').trim().replace(/```json|```/g, '').trim();
  const m = t.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : t);
}

// A request can blow the model's limits two different ways, and they surface as different
// errors. Too many BYTES is a 413 request_too_large. Too many TOKENS once the PDF is
// rasterized is a 400 "prompt is too long: N tokens > 1000000 maximum". The old drop-biggest
// backstop only tested for the 413 wording, so a 455-page packet — which is under the 32MB
// byte cap but ~1.1M tokens — sailed past the guard and threw, taking the whole delivery down.
// Match BOTH so any overflow routes to the same drop/for-fallback handling.
function isRequestTooLarge(msg) {
  return /\b413\b|request_too_large|too\s*large|prompt is too long|maximum\s+context|tokens\s*>\s*\d/i.test(String(msg || ''));
}

// ----------------------------------------------------------------------------
// Step 1 — identify the REAL forms present across the documents, and read the
// property address. The "real vs referenced" rule is the key lesson from the
// proof: a form counts only if its own pages are in the package.
// ----------------------------------------------------------------------------
const IDENTIFY_PROMPT =
  'These PDFs are a buyer-side disclosure delivery (one combined packet and/or several single-form PDFs). ' +
  'Identify every distinct California real estate disclosure/report form that is ACTUALLY INCLUDED as its own form ' +
  '(its own pages are physically in the package). Use the standard CAR code and full name. ' +
  'CRITICAL: a form counts as present ONLY if its own form pages are here. Do NOT list a form merely because it is ' +
  'referenced, cross-mentioned, or described inside another form. Examples of what NOT to count: the TDS Section III ' +
  '"Agent Inspection Disclosure" is part of the TDS, not a separate AVID; SBSA discussing wildfire/natural hazards is ' +
  'not a separate Wildfire or NHD form; the DIA describing the ESD is not an ESD. Also read the property street ' +
  'address from the forms.\n' +
  'Also list these as their own present documents when their pages are physically here: the Natural Hazard ' +
  'Disclosure report (any provider — FANHD, JCP-LGS, Disclosure Source); a signed NHD acknowledgment/receipt page ' +
  '(a page where the buyer and/or seller acknowledge receipt of the Natural Hazard Disclosure) as a document ' +
  'DISTINCT from the NHD report itself, named "NHD Receipt". CRITICAL: this receipt/acknowledgment page is very ' +
  'often a SINGLE page that is TITLED "Natural Hazard Disclosure Statement" and shows the flood/fire hazard ' +
  'determinations, so it LOOKS like the NHD report. Identify it as the "NHD Receipt" (NOT the full NHD report) ' +
  'whenever the page signals it is the signature/acknowledgment page, e.g. it is labeled "(Signature Page)", or ' +
  'reads "acknowledgment/acknowledgement page", "Buyer acknowledges receipt of the entire NHD report", or "This ' +
  'acknowledgement page does not represent the entire natural hazard disclosure report" (common providers: MyNHD, ' +
  'FANHD, JCP-LGS). A lone such page satisfies the NHD Receipt, not the multi-page NHD report; list "NHD Receipt" ' +
  'for it, and list the full "NHD" report only when the actual multi-page hazard report pages are present. Also list ' +
  'the RECEIPT/acknowledgment page for the ' +
  '"Homeowner\'s Guide to Environmental Hazards and Earthquake Safety" booklet — both the standard CAR receipt and ' +
  'custom brokerage equivalents such as a "Receipt for Links to Booklets" page (a page acknowledging receipt of the ' +
  'environmental hazards / earthquake safety / HERS / lead booklets). Name that receipt clearly, e.g. ' +
  '"Earthquake/Environmental Hazards Booklet Receipt". CRITICAL: the booklet ITSELF (the multi-page informational ' +
  '"Homeowner\'s Guide to Environmental Hazards and Earthquake Safety", "Environmental Hazards: A Guide for ' +
  'Homeowners...", or earthquake-safety guide content) is NOT a receipt. Count a booklet receipt as present ONLY when ' +
  'an actual ACKNOWLEDGMENT page is included, one with a signature/initial line or wording like "I/we acknowledge ' +
  'receipt of ...". If only the informational booklet pages are present with no such signed/signable acknowledgment ' +
  'page, do NOT list any booklet receipt as present. Also recognize the WBSA (Wooden Balconies and Stairs ' +
  'Addendum, C.A.R. Form WBSA) when its page is present.\n' +
  'For EACH form, also read its printed REVISION DATE and return it as "revision" in M/YY form. Read the ACTUAL ' +
  'date printed on THAT form; NEVER copy a date shown in these instructions or in the JSON example below. CAR forms ' +
  'print the revision under the title (e.g. "C.A.R. Form <CODE>, Revised <M/YY>") and again in the footer (e.g. ' +
  '"<CODE> REVISED <M/YY>"); read the digits actually printed there. If a multi-page form shows DIFFERENT revision ' +
  'dates on different pages (CAR sometimes leaves an older stamp on an interior page, e.g. an SBSA whose page 13 ' +
  'reads "6/25" while the rest read "6/26"), treat the date on the form\'s FIRST/title page as the form\'s version; ' +
  'if the first page is unreadable, use the MOST RECENT date seen across the form\'s pages, never the oldest. ' +
  'Local/county forms (e.g. an Orange County ' +
  'Local Area Disclosure) print their own date. Return an empty string for "revision" if the mark is unreadable or ' +
  'no revision date is printed on the form; never guess and never echo the placeholder.\n\n' +
  'For EACH form, also read WHEN THE SELLER SIGNED IT and WHO signed as seller, and return them as ' +
  '"signed" and "seller". "signed" is the date written or applied beside the SELLER\'S signature on that ' +
  'form, in M/D/YYYY form; if several seller signature dates appear on one form, return the LATEST. Read the ' +
  'date BESIDE THE SIGNATURE - never the form\'s revision stamp, never a date printed inside an answer or an ' +
  'explanation, and never an escrow, listing or closing date. If no seller signature date is legible on the ' +
  'form, return an empty string: never estimate one, never carry a date over from another form, and never echo ' +
  'a date shown in these instructions or in the JSON example below. "seller" is the seller/transferor name(s) ' +
  'exactly as printed or signed on that form, including a trust or entity name and any "as Trustee" wording; ' +
  'empty string if not legible.\n' +
  'These two fields are how a package from a PREVIOUS SALE of this same property is told apart from the current ' +
  'one, which decides whether the form counts at all, so accuracy matters far more than completeness here: an ' +
  'empty string is always better than a guess.\n\n' +
  'Respond with ONLY this JSON (no prose, no fences): ' +
  '{"property_address":"<street, city, state, zip>","forms":[{"code":"<CODE>","name":"<full form name>","revision":"<M/YY, read from the form>","signed":"<M/D/YYYY beside the seller signature, or empty>","seller":"<seller name(s) as printed, or empty>"}]}';

// ----------------------------------------------------------------------------
// Step 1b — DEDICATED answer-review pass. Split out of IDENTIFY_PROMPT on purpose
// so the detail work (read EVERY marked answer, pair each Yes with its OWN
// explanation, catch blanks, catch answer/explanation mismatches) gets a focused
// prompt instead of competing with form-ID + revision reading in one overloaded
// call. Reads the same PDFs; returns response_flags + key_answers only.
// ----------------------------------------------------------------------------
// ----------------------------------------------------------------------------
// DO NOT RE-ADD A "YOU ARE SEEING A SUBSET" PARAGRAPH TO THIS PROMPT.
//
// One was added on 2026-09-15 telling the review it sees only the selected pages
// and must never claim a cited attachment is missing. It worked, and it cost a
// real finding. The TDS operating-condition contradiction (box marked No while
// "built-in BBQ" is written on the explanation line, i.e. rule (c)) was caught in
// 2 of 2 runs before that paragraph and 0 of 4 passes after it. The paragraph sat
// immediately ahead of rule (c) and appears to have pulled attention off it.
// Reverted the same day.
//
// The protection does NOT need the model's cooperation and is not in this prompt:
// citesAnUnseenAttachment and the empty-entries branch of validateAddendumFlags
// both route those claims to VERIFY deterministically, whatever wording the
// review uses. Adding prompt text here to chase noise that is already filtered
// downstream trades a guaranteed fix for an unguaranteed one.
//
// Anything added to this prompt must be re-measured against rule (c) on 3499
// A past deal (~/Downloads/Disclosures.pdf) before it ships.
// ----------------------------------------------------------------------------
const ANSWER_REVIEW_PROMPT =
  'These PDFs are a buyer-side disclosure delivery (one combined packet and/or several single-form PDFs). Review the ' +
  'SELLER\'S MARKED ANSWERS on every form that has questions/answers (SPQ and its addendum, TDS, SBSA, ESD and similar ' +
  'Q&A disclosures) and flag responses the buyer side would send back to be corrected or completed. READ the ACTUAL ' +
  'marked answer for each item (Yes / No / blank); do not just note items to verify. Work through each Q&A form ' +
  'SECTION BY SECTION and SUB-ITEM BY SUB-ITEM, and do NOT skip any lettered or numbered sub-item: read the TDS ' +
  'Section C items C1 through C14 individually, and every SPQ sub-item individually (e.g. 6G, 7A, 14A, 14B, 14C).\n' +
  'Flag:\n' +
  '(a) a question or sub-item left BLANK / unanswered (issue "unanswered"). This INCLUDES conditional sub-items, but ' +
  'you MUST obey the skip-logic the form PRINTS next to the item, e.g. "(if No, leave (1) and (2) blank)", "(if No, ' +
  'leave (2) blank)", "If yes to (1), ...", "If Yes to [parent], ...". A box the form\'s own printed instruction ' +
  'directs the seller to leave blank is CORRECTLY blank — NEVER flag it. These conditionals are often NESTED, not ' +
  'flat: a sub-item can depend on ANOTHER sub-item, not on the top parent. WORKED EXAMPLE, SPQ 7E: the parent "built ' +
  'before 1978" is Yes, which requires 7E(1); if 7E(1) is answered No, the form prints "if No, leave (2) blank", so ' +
  '7E(2) is CORRECTLY blank and must NOT be flagged — and 7E(1), being answered No, is not blank either. Flag a ' +
  'conditional sub-item "unanswered" ONLY when the exact answer it names is actually Yes (flag 7E(2) only if 7E(1) is ' +
  'Yes) AND that sub-item\'s own Yes/No box — which may sit at the END of a line that WRAPS onto a second visual ' +
  'line — is truly empty. Name the exact sub-item that is genuinely blank; never carry a blank from (2) onto (1) or ' +
  'the reverse (this same nesting applies to 8E(1)/8E(2), 13B(1)/13B(2), 14F(1)/14F(2) and any "If yes to (n)" line). ' +
  'Conditional sub-items are NOT always numbered: many parents are followed by an unnumbered follow-up line printed ' +
  'directly beneath them - e.g. SPQ 13C ("A pool heater on the Property") and 13D ("A spa heater on the Property") ' +
  'each have their OWN "If yes, is it operational?" line, and the same "If yes, ..." pattern appears elsewhere. Treat ' +
  'each such line as the conditional of the item DIRECTLY ABOVE it. CRITICAL - adjacent identical conditionals: 13C ' +
  'and 13D print the SAME "If yes, is it operational?" text on consecutive lines, so read each letter\'s operational ' +
  'box SEPARATELY and align it to THAT letter\'s own parent. It is common and correct for one to be blank and the ' +
  'next filled: whichever letter\'s parent is No has its "is it operational?" line correctly blank, and whichever ' +
  'letter\'s parent is Yes has that line answered. READ THE ACTUAL BOXES on the page to decide which is which. ' +
  'This document may have either polarity, or both letters the same. NEVER assume a letter is Yes or No because an ' +
  'instruction, an example, or a previous document said so, and NEVER report an answer you did not directly observe ' +
  'on this page. NEVER carry a blank from one letter\'s conditional onto the adjacent ' +
  'letter; before flagging a conditional blank, confirm THAT letter\'s OWN parent is marked Yes AND the box on THAT ' +
  'letter\'s own line is truly empty. ' +
  'FOLLOW-UP LINES ARE NOT THE QUESTION. When the main Yes/No box of an item IS marked, never report that item as ' +
  'unanswered because a follow-up line under it is blank. In particular: SPQ 9A\'s "If yes, was federal flood ' +
  'disaster assistance conditioned upon ... flood insurance" applies ONLY when the explanation describes FEDERAL ' +
  'FLOOD disaster assistance; for any other relief, insurance or settlement it is correctly blank. SPQ 11D\'s "If so, ' +
  'when and by whom" line is detail, not a Yes/No, and is covered when the item 11 explanation describes the ' +
  'treatment. ' +
  'Do NOT flag a conditional sub-item when its parent is No or blank, since ' +
  'it correctly stays blank;\n' +
  '(b) ANY sub-item marked YES whose OWN explanation is BLANK, ILLEGIBLE, or TOO VAGUE to understand (issue ' +
  '"yes_no_explanation"). FIRST be certain the YES box is the one actually marked: these packages are SCANNED, and ' +
  'the Yes column (left) sits directly beside the No column (right), so do not transpose them. Treat a sub-item as ' +
  'Yes ONLY when the Yes box is clearly and affirmatively checked. If the No box is checked, the box is blank, or the ' +
  'mark is faint, ambiguous, or you are not certain which box is checked, treat the answer as not-Yes and do NOT ' +
  'raise a yes_no_explanation flag for it. Never infer Yes from a written explanation, a neighboring sub-item, or a ' +
  'shared item-level explanation line: on the SPQ and TDS a single Explanation line serves the whole numbered item, ' +
  'so it belongs to whichever sub-item(s) are actually Yes, not to one marked No. ' +
  'The rule is universal APART FROM the one narrow exception stated at the end of this rule: every Yes on a Q&A form ' +
  'must have its own written explanation, on ' +
  'the TDS and the SPQ alike, regardless of which question or letter it is. Check each Yes sub-item SEPARATELY: when ' +
  'several sub-items in a row are marked Yes but only ONE explanation is written, do NOT assume that one explanation ' +
  'covers the others. Determine which sub-item the explanation actually addresses, and flag every OTHER Yes sub-item ' +
  'as missing its explanation, naming the exact sub-item. ' +
  'EXCEPTION - SPQ 13B, 13C, 13D and any "If yes, is it operational?" line: these ask whether a feature EXISTS or ' +
  'WORKS, not whether something is wrong. A Yes means the Property HAS operational sprinklers, a pool heater, or a ' +
  'spa heater. That is not an adverse condition, and the form already asks the follow-up directly underneath - ' +
  '13B(1) automatic vs manual, 13B(2) areas not covered, and the "is it operational?" line beneath 13C and 13D. ' +
  'Those follow-ups ARE the detail, so they cover it. A Yes on 13B, on 13C, on 13D, or on an "is it operational?" ' +
  'line NEVER needs a written explanation and must NEVER be flagged "yes_no_explanation" or ' +
  '"explanation_on_addendum" for a missing explanation. Do not flag these as unexplained even when the item-level ' +
  '"If Yes to any, provide explanation" line is blank or addresses only a different sub-item. ' +
  'This exception covers ONLY those items and ONLY the missing-explanation rule - it does not stop you flagging them ' +
  'under any other rule, such as a genuinely unanswered box. Everything else in item 13 is unaffected: 13A (diseases ' +
  'or infestations), 13B(2) (areas the sprinklers do not cover) and 13E (defects, leaks, cracks, repairs, or other ' +
  'problems) all report actual problems, so a Yes on any of those DOES require its own written explanation and is ' +
  'flagged as usual;\n' +
  '(b2) SEPARATE EXPLANATION ADDENDUM. Sellers often write their explanations on a separate sheet instead of on the ' +
  'form ("Attach additional sheets if necessary" is printed on the TDS itself). That sheet is usually titled ' +
  'something like "Disclosure / Questionnaire Explanations", and it numbers its entries at the ITEM level (e.g. "7.", ' +
  '"8.", "14.") while the SPQ asks at the SUB-item level (7A, 7B, 7C). If a Yes sub-item has NO explanation on the ' +
  'form itself, but an explanation for that ITEM exists elsewhere in this package, you MUST NOT report it as having ' +
  'no explanation, and you MUST NOT treat it as satisfied either. One item-level summary does not automatically ' +
  'satisfy every Yes sub-item under it, and that judgment is a human\'s to make, not yours. Instead raise ' +
  '"issue":"explanation_on_addendum", set "document" to the name/title of the sheet where you found it, set ' +
  '"addendum_item" to the entry number EXACTLY as printed on that sheet (e.g. "7", "14", or "C" for the TDS ' +
  'section), and set "reason" to a SHORT VERBATIM quote of what that entry actually says. Do this per Yes ' +
  'sub-item. Only use "yes_no_explanation" when there is genuinely no explanation ANYWHERE in the package, on the ' +
  'form or on any separate sheet;\n' +
  'NEVER invent an addendum entry. You may only raise "explanation_on_addendum" for a sub-item whose ITEM NUMBER ' +
  'actually appears on the sheet: if the sheet lists entries 5, 7, 8, 11, 13 and 14, then SPQ 6G has NO entry ' +
  '(there is no 6). Do not stretch a numbered entry to cover a sub-item it does not address;\n' +
  // ADDENDA READ BY MEANING (Megan, 2026-12-02, after a past deal: "when a package has any addendum, the audit
  // reads it by meaning ... Never treat a possible match as settled, and never invent a quote").
  '(b2a) ADDENDA READ BY MEANING. Many sellers explain their Yes answers on an addendum (ADM, "Addendum No. ONE", ' +
  'TOA, a typed explanations page) in plain sentences WITHOUT item numbers ("The roof leaked in 2023 and was ' +
  'repaired"). When this package has ANY addendum or explanations page, then for EACH Yes sub-item with no ' +
  'explanation on the form and no numbered entry (b2), read every addendum by MEANING and look for a sentence ' +
  'that plausibly explains that Yes. If you find one, raise "issue":"explanation_possible_match", set "document" ' +
  'to the addendum\'s title as printed, and set "quote" to that sentence copied WORD FOR WORD (at most about 25 ' +
  'words, trimmed but never reworded). When the sentence is a LEAD-IN to a list or lettered sub-items ' +
  '("Seller has also completed the following improvements during ownership:" then a. through e.), quote the ' +
  'lead-in AND the sub-item(s) that cover this Yes, joined as written ("...during ownership: c. New water heater ' +
  'installed 2022"); never quote the lead-in alone and never end a quote at a colon. ' +
  'This is a POSSIBLE match for a person to confirm, never settled: do not ' +
  'treat the question as answered. NEVER invent, paraphrase or tidy a quote; if you cannot read the sentence ' +
  'exactly, do not quote it. Raise "yes_no_explanation" ONLY when no sentence in ANY addendum or explanations page ' +
  'plausibly covers that Yes;\n' +
  '(b3) EXPLANATION ON THE WRONG LINE OR UNDER THE WRONG LETTER. If a Yes sub-item\'s explanation IS written on ' +
  'the form but on ANOTHER item\'s explanation line (e.g. the item 7 alterations written on the item 8 line), or ' +
  'labeled with the wrong letter (e.g. labeled "D" while D is No and E is the Yes), do NOT use "yes_no_explanation" ' +
  'or "explanation_unclear": the seller did explain it. Raise "issue":"explanation_misplaced", set "found_on" to ' +
  'where it actually is, in a few words ("the item 8 explanation line", "labeled 15D"), and "reason" to a short ' +
  'quote of it;\n' +
  '(b4) "explanation_unclear" IS FOR AN EXPLANATION THAT CANNOT BE UNDERSTOOD, not one that could say more. An ' +
  'explanation that says WHAT happened answers the question ("rodent extermination by exterminator", "roof ' +
  'replaced", "water heater strapped"). Do NOT flag it for leaving out when it happened, who did it, which company, ' +
  'the cost, or other detail the form line does not ask for. Use "explanation_unclear" only when a reader cannot ' +
  'tell what the seller is disclosing (illegible, contradictory, or a fragment with no meaning). The same goes for ' +
  '"yes_no_explanation": if an explanation for the item IS written, do not raise it because the explanation does ' +
  'not also say which, when, who or how; raise it only when nothing addresses that Yes at all;\n' +
  '(b5) SPQ 7E (built before 1978): a Yes needs an explanation ONLY when 7E(1) or 7E(2) is also Yes. If both are ' +
  'No (or the house is simply pre-1978), do not raise yes_no_explanation for 7E. If you do raise it, say in "reason" ' +
  'which of 7E(1) / 7E(2) is Yes;\n' +
  'ALSO return "addendum_entries": list EVERY entry you can see on any separate explanations sheet in this package, ' +
  'as {"form":"SPQ|TDS","item":"<entry number exactly as printed, e.g. 7 or C>","text":"<verbatim text>"}. List ' +
  'them all, even ones no Yes sub-item needs. Return [] if there is no such sheet in this package. Every ' +
  'A seller\'s sheet may key its entries with a mistyped code ("SPG 5B", "Seller Questionnaire") or by sub-item ' +
  '("SPQ 7A" covers 7A); read it as the SPQ (or TDS) item it plainly means, and record it with "form":"SPQ" and ' +
  'the item as printed. ' +
  '"explanation_on_addendum" you raise MUST correspond to one of these entries;\n' +
  '(c) a sub-item that HAS a written explanation but whose box is marked NO or left BLANK: a seller writes an ' +
  'explanation only when the answer is Yes, so the mark should be Yes. Set "issue":"answer_contradicts_package", ' +
  '"discrepancy_type":"incorrect", "marked" = the marked answer (No or blank), "should_be":"Yes", and "reason":"an ' +
  'explanation is provided, so this should be marked Yes";\n' +
  '(d) an answer that CONTRADICTS a fact evident in this package (the seller likely marked it wrong) — read the ' +
  'actual mark and report it. In particular:\n' +
  '   - HOA / common interest: the property counts as an HOA or common interest development if ANYTHING indicates ' +
  'one: an HOA or CC&R disclosure is present, HOA dues are referenced, the property is described as a condominium, ' +
  'TIC (tenancy in common), planned unit development, or common interest subdivision, OR the seller\'s OWN answers ' +
  'establish it (SPQ 6G marked Yes, or SPQ 14A, 14B, or 14C marked Yes, or an explanation stating there is an HOA). ' +
  'When it does, these specific items MUST be YES: check EACH one individually and flag EVERY one marked No or left ' +
  'blank, do not stop after the first. The items are SPQ 6G; SPQ 14A (is a condo/PUD/common interest subdivision), ' +
  '14B (HOA has authority), 14C (common area), 14D (CC&R\'s or other deed restrictions/obligations), and 14F ' +
  '(CC&R\'s or HOA committee with authority over improvements); and TDS Section C common-interest/HOA items (e.g. ' +
  'C12, C13, C14). When the property is NOT in an HOA or common interest development, Section 14 is "(IF ' +
  'APPLICABLE)" and leaving all of 14A-14F blank is CORRECT: never flag them unanswered. ' +
  'An HOA that has authority necessarily has governing documents, so a No on 14D or 14F while 14B ' +
  'or 14C is Yes is contradictory. Name the exact sub-item in each flag and state it should be YES because the ' +
  'property is in an HOA. Being correctly marked Yes does NOT exempt these section-14 / HOA items from the ' +
  'explanation requirement: every one marked Yes still needs its own written explanation, so also flag under rule ' +
  '(b) any such Yes whose explanation is blank or missing. EXCEPTION: SPQ 14E (pending or proposed dues increases, ' +
  'special assessments, rules ' +
  'changes, insurance issues, or litigation) and 14F(1) are fact-specific "are you aware of..." questions that can ' +
  'legitimately be No even in an HOA; do NOT auto-flag those, and flag 14E only if an explanation or another ' +
  'document shows such a matter actually exists.\n' +
  '   - SHARED WALLS: a condominium, townhouse or other attached unit (a unit number in the property address, or the ' +
  'package or the seller\'s own answers describe a condo/townhouse) shares walls with its neighbors, so TDS C2 and ' +
  'SPQ 15D (features shared in common with adjoining landowners, such as walls, fences and driveways) must be YES. ' +
  'Flag each one marked No or left blank, saying it should be YES because the unit shares walls. Also flag TDS C2 ' +
  'and SPQ 15D answered differently from each other: they ask the same question. (Megan, 1131 Alta Loma #415: a ' +
  'buyer-side TC sent both back.)\n' +
  '   - NOT WORTH CHASING (Megan cut these from the email to the agent): (1) SPQ 7A vs 7B: ' +
  'work done for energy or water efficiency (tankless water heater, solar, insulation, efficient fixtures) is ' +
  'disclosed under 7B; when 7B is Yes, do NOT say 7A should be Yes for that same work. (2) The SOLAR form\'s system ' +
  'age and installation date are the seller\'s estimates: never flag them because a permit, BuildFax or other record ' +
  'shows a different date. (3) SOLAR 3B(2)(A), the net metering tier or rate: whatever the seller wrote is their ' +
  'answer; never ask them to clarify it.\n' +
  '   - MAINTENANCE IS NOT A PROBLEM. Some questions ask about PROBLEMS, not about work done: SPQ 8A (defects in ' +
  'systems), 11B (problems with pests), 11C (pest damage/odors), 11D (treatment or eradication of pests, or repair ' +
  'of their damage), 13A (diseases or infestations of plants) and 13E (defects, leaks, cracks, repairs or other ' +
  'problems with sprinklers/pool/spa). Do NOT say one of these should be Yes merely because the package mentions ' +
  'ROUTINE SERVICE, MAINTENANCE, UPGRADES, REPLACEMENTS or REMODELING ("monthly pest control", "pool equipment ' +
  'replaced", "sprinkler lines redone", "new water heater"). That is the seller looking after the house, not a ' +
  'problem. Flag one of these items only when the package describes an ACTUAL problem: something broken, leaking, ' +
  'cracked, failed, damaged, an infestation, termites, rodents, mold.\n' +
  '   - Provided documents: SPQ Section 6 asks whether specific reports/booklets/advisories were provided (e.g. 6K). ' +
  'If that document is PHYSICALLY PRESENT in this package, the matching "provided?" box should be YES; flag it if it ' +
  'is not marked YES.\n' +
  '   - WBSA consistency: if a WBSA (Wooden Balconies and Stairs Addendum) is in this package, then the SPQ ' +
  'question about wooden balconies / decks / stairways / elevated wooden elements / SB 326 or SB 721 inspection ' +
  '(this is SPQ 6K) should be answered consistently — i.e. YES. If SPQ 6K is marked NO while a WBSA was provided, ' +
  'flag it: the seller provided a WBSA, which is inconsistent with a No on 6K.\n' +
  '   - Year built / lead paint: if the property\'s year built is evident anywhere in the package, the pre-1978 ' +
  'lead-based-paint question (SPQ 7E) must match it — built 1978 or later means 7E should be NO; built before 1978 ' +
  'means 7E should be YES (and an LPD is required). Flag a contradicting answer. If the year built is NOT in the ' +
  'package, skip this check.\n' +
  'ALSO check TDS Section I (COORDINATION WITH OTHER DISCLOSURE FORMS, "Substituted Disclosures", near the top of ' +
  'TDS page 1). It has three boxes: "Inspection reports completed pursuant to the contract of sale or receipt for ' +
  'deposit", "Additional inspection reports or disclosures: ____", and "No substituted disclosures for this ' +
  'transfer". At least ONE must be checked. If NONE of the three is checked, return a flag with "form":"TDS", ' +
  '"item":"Section I", "issue":"unanswered", "marked":"blank", and "reason":"none of the Section I (Substituted ' +
  'Disclosures) boxes is checked; one of them, usually \'No substituted disclosures for this transfer\', should be". ' +
  'If "Additional inspection reports or disclosures" is checked but its line is blank, flag it "detail_incomplete". ' +
  '(Megan, 2026-10-23.)\n' +
  'ALSO check TDS Section II (the Seller\'s Information checklist of features the property HAS). Go through EVERY row ' +
  'of this checklist in order and do not skip any. For any item the ' +
  'seller marked the property HAS but left its REQUIRED DETAIL blank, raise a "detail_incomplete" flag: in ' +
  'particular (a) Water Heater checked but its type (Gas/Solar/Electric) all blank; (b) a Pool, Spa, or Pool/Spa ' +
  'Heater shown present but its type (Gas/Solar/Electric) box not checked; (c) Roof checked or its Type filled but ' +
  'the Age left blank; and any similar checked item whose type or age line is blank (Water Supply type, Gas Supply ' +
  'type). ALSO, the fill-in fields in the BOTTOM block of TDS page 1 are expected to be completed by the seller: ' +
  'flag each of these as "detail_incomplete" whenever its line is left BLANK, even if no adjacent box is checked: ' +
  '"Exhaust Fan(s) in:" (location), "220 Volt Wiring in:" (location), "Fireplace(s) in:" (location), and "Roof(s): ' +
  'Type" and "Age". For EACH, return a flag with "form":"TDS", "item" = the item name including ' +
  'its TDS subsection (e.g. "II A Water Heater", "II A Pool/Spa Heater", "II A Roof", "II A Exhaust Fan(s)"), ' +
  '"issue":"detail_incomplete", "marked":"present", and ' +
  '"reason" = the specific blank detail phrased to drop into a request, e.g. "the type (Gas/Solar/Electric) is left ' +
  'blank", "the Age is left blank", or "the location is left blank". For the Section II CHECKLIST items (not the ' +
  'bottom fill-in block) do NOT flag an item that is simply not checked / not present.\n' +
  'ALSO check these REQUIRED HEADER FIELDS and flag any that are blank with "issue":"unanswered": (1) the TDS ' +
  'disclosure date, the "...AS OF (DATE) ____" line near the top of TDS page 1 (the date the seller completes the ' +
  'TDS, NOT a signature or DocuSign date); return "form":"TDS", "item":"disclosure date", "reason":"the disclosure ' +
  'date near the top of page 1 is left blank". (2) the SPQ Assessor\'s Parcel Number ("Assessor\'s Parcel No.") in ' +
  'the SPQ page 1 header; return "form":"SPQ", "item":"APN", "reason":"the Assessor\'s Parcel Number in the header ' +
  'is left blank". Flag these only when the field is genuinely blank.\n' +
  'ALSO check the FHDS (Fire Hardening and Defensible Space Disclosure and Addendum, C.A.R. Form FHDS) if its pages ' +
  'are anywhere in the package (it may be embedded inside a combined packet). WHICH PARAGRAPHS ARE REQUIRED DEPENDS ' +
  'ON THE YEAR THE PROPERTY WAS BUILT - do not demand Section 2B/2C from a newer home. Per the form\'s own paragraph ' +
  '1A, the paragraph 2 fire-hardening questions apply ONLY to properties built BEFORE January 1, 2010; paragraph 1B ' +
  'requires Section 3 for ANY high or very high fire hazard severity zone property with no year condition. ' +
  'Paragraph 2 carries its own header checkbox reading "Property is built on or after January 1, 2010. Paragraphs 2B ' +
  'and 2C do not have to be completed". So: (i) if that header box IS checked, or the package shows the property was ' +
  'built in 2010 or later, Sections 2B and 2C are CORRECTLY BLANK and must NEVER be flagged - only Section 3 is ' +
  'required; (ii) only when the property was built before 2010 are the Section 2 fire-hardening boxes required. ' +
  'Section 3 is required either way, specifically Section 3A ' +
  'marked (the Property IS or is NOT subject to a local vegetation management ordinance) AND a Section 3C ' +
  'responsibility option selected. Raise a flag only for a part that is genuinely required and genuinely incomplete: ' +
  '"form":"FHDS", "item" = the incomplete part (e.g. "Section 2" ' +
  'or "Section 3"), "issue":"verify_mismatch", "reason" = a complete request sentence naming only the parts actually ' +
  'needed, e.g. "the FHDS is present but Section 3 is not completed; please mark Section 3A, ' +
  'select a Section 3C option, and resend the FHDS". If you cannot tell the year built from the package and the ' +
  'paragraph 2 header box is unchecked, ask about Section 3 only and do NOT assume Section 2 is owed. Do NOT flag an ' +
  'FHDS that is complete for its year, and do NOT raise this if no FHDS is in the package.\n' +
  'ALSO check TDS SECTION III (the Agent\'s Inspection Disclosure block for the agent/broker REPRESENTING THE SELLER — ' +
  'the listing agent; this is the TDS\'s own Section III, NOT a separate AVID form). It is complete only when exactly ' +
  'ONE of its three boxes is checked: (1) "See attached Agent Visual Inspection Disclosure (AVID Form)", (2) "Agent ' +
  'notes no items for disclosure", or (3) "Agent notes the following items". If a TDS is present but NONE of the ' +
  'three Section III boxes is checked, raise a flag: "form":"TDS", "item":"Section III", "issue":"verify_mismatch", ' +
  '"reason" = a complete request sentence, e.g. "the TDS is present but Section III (the listing agent\'s Inspection ' +
  'Disclosure) has none of its three boxes checked; please have the listing agent complete Section III (check the ' +
  'AVID box, \'notes no items for disclosure\', or \'notes the following items\') and resend the TDS". Do NOT flag ' +
  'Section IV (the Agent Obtaining the Offer block) as incomplete — on a buyer-represented deal that block is ' +
  'completed by our side later and is expected to be blank. Do NOT raise this if a Section III box is already ' +
  'checked, and do NOT raise it if no TDS is in the package.\n' +
  'ALSO inspect the SELLER signature block(s) on the signed disclosure forms (TDS, SPQ, SBSA and similar). The pre-' +
  'printed party name on a form (the typed "Seller" name line, which is often a trust or LLC) is NOT the signature ' +
  'and must NEVER by itself trigger this flag. Judge ONLY by how the seller actually SIGNED. Raise an entity_signer ' +
  'flag ONLY when, across the ENTIRE package, the seller signed with a bare entity name (trust, LLC, corporation, ' +
  'estate, or partnership) and NO individual ever signed in a representative capacity. If an individual signs in a ' +
  'representative capacity ANYWHERE in the seller signing blocks (e.g. "Jane Smith, Trustee", "John Doe, Manager", ' +
  '"..., its President", or a DocuSign signature showing an individual person\'s name), the signature is CORRECT: do ' +
  'NOT flag it. When you are not certain an individual signed in a representative capacity, do NOT raise this flag. ' +
  'When you do flag, return "form":"Seller signature", "item":"entity signer", ' +
  '"issue":"entity_signer", and "reason" = a one-line request naming the entity, e.g. "Seller signed as an entity ' +
  '(Smith Family Trust); please have the seller sign as an individual on behalf of the entity (e.g. Jane Smith, ' +
  'Trustee or authorized signer)". Do NOT flag an ordinary individual seller signature.\n' +
  'Do NOT moralize about whether a disclosed issue is concerning, and do NOT review forms with no questions ' +
  '(receipts, booklets, profiles, AVID, certifications).\n' +
  'For EACH flag return: "form" (e.g. SPQ, TDS); "item" = the CONCISE question code ONLY (e.g. 6K, C14, 14C, 7E) ' +
  'with NO words like "Section" or "Item" and NO parentheticals such as "(common area)"; "issue"; "marked" = the ' +
  'marked answer ("Yes", "No", or "blank"). For a CORRECTION (answer_contradicts_package), classify it into ONE ' +
  '"discrepancy_type" and fill the matching fields, so each reads like a TC requesting revised disclosures:\n' +
  '  - "incorrect" (the Yes/No answer is wrong on its face): set "should_be" (Yes/No) and "reason" = one concise ' +
  'factual reason (e.g. "the property is a condominium").\n' +
  '  - "inconsistent" (one form\'s answer genuinely conflicts with a RELATED answer on another form that actually ' +
  'addresses it): set "other_form" AND set "reason" to the SPECIFIC conflicting answer on that other form (e.g. ' +
  '"the seller indicates they occupy the property") so the request is not vague. Flag a REAL conflict only, do not ' +
  'invent one. Real example: SPQ 18E marked "property is tenant occupied = Yes" conflicts with the TDS where the ' +
  'seller indicates they occupy the property. If you cannot point to a concrete conflicting answer on a specific ' +
  'form, do not use this type. The two answers must be about the SAME thing: TDS C8 asks only about flooding, ' +
  'drainage or grading problems, so a leak through a roof, deck, window, pipe or appliance disclosed on SPQ 10A is ' +
  'NOT a reason to change C8; only flooding, drainage, grading, standing water or runoff is.\n' +
  '  - "document" (a supporting document in the package contradicts it): set "document" = the doc (e.g. "a WBSA ' +
  '(Wooden Balconies and Stairs Addendum)") and "should_be".\n' +
  '  - "transaction" (information elsewhere in the transaction contradicts it): set "source" = one of MLS, title, ' +
  'the HOA documents, the purchase agreement, the legal description, escrow instructions.\n' +
  'Keep each reason to ONE concise sentence, state FACTS only, do NOT use "appears", "may", or "possibly", and do ' +
  'NOT use em or en dashes in any field.\n' +
  'ALSO return key_answers for the facts we cross-check against our own records: "spq_7e" = the marked answer to ' +
  'SPQ question 7E, which is the PARENT line reading "Whether the Property was built before 1978 (if No, leave (1) ' +
  'and (2) blank)" — one of "yes" / "no" / "blank", or "na" if there is no SPQ in the package. READ THE BOX ON THAT ' +
  'PARENT LINE ITSELF. 7E is immediately followed by its own sub-items 7E(1) (whether lead-based paint renovations ' +
  'were started or completed) and 7E(2) (whether those renovations complied with the EPA Lead-Based Paint Renovation ' +
  'Rule), and EACH has its own Yes/No boxes on the lines directly beneath 7E. A Yes on 7E sitting above a No on ' +
  '7E(1) and/or 7E(2) is NORMAL AND CORRECT — the seller is saying the home predates 1978 but no such renovation ' +
  'happened. NEVER take 7E\'s value from 7E(1) or 7E(2). Reporting a sub-item\'s No as the parent\'s answer makes us ' +
  'send the seller a "should be Yes" correction for an answer that is already right; "hoa_any_no" = ' +
  '"yes" if ANY HOA / common-interest question (TDS Section C items C12/C13/C14, SPQ 6G, SPQ Section 14) is marked ' +
  'No or left blank, "no" if they are all Yes, "na" if those forms are not present; "fire_clearance" = the marked ' +
  'answer ("yes" / "no" / "blank", or "na" if there is no SPQ) to the SPQ GOVERNMENTAL-section question asking ' +
  'whether there are existing or proposed government requirements that tall grass, brush or other vegetation be ' +
  'cleared or that flammable materials be removed. FIND THIS QUESTION BY ITS DESCRIPTION, NOT BY A FIXED LETTER: it ' +
  'is item 17F on the SPQ revised 12/24 and item 17G on the SPQ revised 6/26, and the letter can move again on other ' +
  'revisions; "fire_clearance_item" = the item letter/number exactly as printed on this form (e.g. "17F" or "17G"), ' +
  'or "" if not found; "fhds" = "yes" if a Fire Hardening Disclosure and Advisory (C.A.R. Form FHDS) is present AND ' +
  'completed as required FOR ITS YEAR BUILT, "no" if an FHDS is present but a REQUIRED part is incomplete, or "na" if ' +
  'no FHDS is in the package. Required for its year means: Section 3 is marked Yes in every case, PLUS the Section 2 ' +
  'compliance boxes ONLY when the property was built before January 1, 2010. If the paragraph 2 header box "Property ' +
  'is built on or after January 1, 2010. Paragraphs 2B and 2C do not have to be completed" is checked, or the package ' +
  'shows the property was built in 2010 or later, a blank 2B/2C is CORRECT and the form still counts as "yes" ' +
  'provided Section 3 is done. Never return "no" solely because Section 2 is blank on a 2010-or-later property.\n\n' +
  'Respond with ONLY this JSON (no prose, no fences): ' +
  '{"response_flags":[{"form":"SPQ","item":"6K","issue":"unanswered|yes_no_explanation|explanation_on_addendum|explanation_possible_match|explanation_misplaced|explanation_unclear|answer_contradicts_package|detail_incomplete|verify_mismatch","discrepancy_type":"incorrect|inconsistent|document|transaction","marked":"Yes|No|blank","should_be":"Yes|No","quote":"<for explanation_possible_match only: the addendum sentence, word for word>","reason":"<for incorrect; for explanation_on_addendum, a short quote of the addendum entry>","other_form":"<for inconsistent>","document":"<for document; for explanation_on_addendum, the sheet it was found on>","source":"<for transaction>","found_on":"<for explanation_misplaced>"}],' +
  '"addendum_entries":[{"form":"SPQ","item":"7","text":"<verbatim text of that entry>"}],' +
  '"key_answers":{"spq_7e":"yes|no|blank|na","hoa_any_no":"yes|no|na","fire_clearance":"yes|no|blank|na","fire_clearance_item":"17F","fhds":"yes|no|na"}}';

/** The review prompt's version, stamped on each flag (2: addenda read by meaning, 2026-12-02). */
const REVIEW_VERSION = 2;

/*
  THE PLAIN FACTS (Megan, 2026-12-03: "go ahead with the plain facts"). Three
  things the review reports as plain facts so CODE can decide, instead of code
  guessing from the wording of a note:
    1. identify: the pages each form sits on, so a PREVIOUS sale's copy of a
       form (judged by its own seller signature date) is never reviewed;
    2. review key answer "tds_section_iii": which box TDS Section III has
       checked, which decides whether a listing-agent AVID is coming;
    3. review flag field "seller_wrote": what the seller wrote on a blank
       question's lines, so a blank the seller explained is not chased.
  OFF by default. On for real runs by the job store's meta/plain-facts:
  {"identify":true} and/or {"review":true} ({"on":true} = both); a trial
  (email-triage-test-background, facts=1 both, facts=identify only identify's
  pages) turns them on for itself, so before and after share one deploy.
*/
/*
  TWO HALVES, SWITCHED APART (measured 2026-12-03): identify's pages change
  only identify's own instructions and cannot crowd out a review rule; the
  review's two facts add to the review's instructions, which has cost a real
  catch before, so they are measured on their own. setPlainFacts(true) turns
  both on; setPlainFacts({ identify, review }) each.
*/
let FACTS_IDENTIFY = false;
let FACTS_REVIEW = false;
function setPlainFacts(on) {
  if (on && typeof on === 'object') { FACTS_IDENTIFY = Boolean(on.identify); FACTS_REVIEW = Boolean(on.review); return; }
  FACTS_IDENTIFY = Boolean(on); FACTS_REVIEW = Boolean(on);
}
const plainFactsOn = () => ({ identify: FACTS_IDENTIFY, review: FACTS_REVIEW });
const IDENTIFY_PAGES_ADDON = '\n\nALSO, for EACH form, return "document": the title of the document it is in (as given), and '
  + '"pages": the first and last page number it occupies within that document, as "first-last" (e.g. "18-20", or "5-5" '
  + 'for one page), counting from 1 at the start of each document. Two copies of the same form are two entries, each '
  + 'with its own pages, signed date and seller.';
const REVIEW_FACTS_ADDON = '\n\nALSO: (1) in "key_answers" add "tds_section_iii": which box is checked in Section III '
  + '(Agent\'s Inspection Disclosure) of the TDS on these pages: "avid" (See attached Agent Visual Inspection Disclosure), '
  + '"no_items" (Agent notes no items for disclosure), "notes" (Agent notes the following items, with items written), '
  + '"none" (no box checked), or "na" if TDS page 3 is not among these pages. (2) On every "unanswered" flag add '
  + '"seller_wrote": anything the seller wrote, word for word, on that question\'s own lines or on the line of the '
  + 'question it follows from (its "If yes" line or parent question); "" if nothing is written.';
const identifyPrompt = () => IDENTIFY_PROMPT + (FACTS_IDENTIFY ? IDENTIFY_PAGES_ADDON : '');
const FHDS_FACTS_ADDON = '\n\nALSO, if a SELLER-SIGNED FHDS (C.A.R. Form FHDS) is among these pages (never a blank template inside a vendor '
  + 'report), add to "key_answers" "fhds_boxes": {"box_2010":"checked|unchecked","unmarked_2b":[the numbers of the 2B lines with '
  + 'neither Yes nor No marked],"unmarked_2c":[the numbers of the 2C lines with neither marked],"a3":"IS|IS NOT|blank","b3":[the '
  + 'numbers of the checked 3B boxes],"c3":[the numbers of the checked 3C boxes]}, read off the boxes themselves (3B(1) and 3C(1) '
  + 'have no box: never list them). Omit "fhds_boxes" when no seller-signed FHDS is among these pages. '
  // THE 12/26 FHDS is renumbered (Megan, 2026-12-17): its footer reads "FHDS REVISED 12/26", Section I asks 1A-1D Yes/No,
  // Section II is 2A/2B, Section III is 1A-1D. Read it in its own shape; lib/fhds-rules decides by version.
  + 'IF THAT FHDS\'S FOOTER READS "FHDS REVISED 12/26", report it in this shape instead: {"version":"12/26","i_1a":"yes|no|blank",'
  + '"i_1b":"yes|no|blank","i_1c":"yes|no|blank","i_1d":"yes|no|blank" (the Section I Yes/No marks; 1D asks whether any home was '
  + 'built before January 1, 2010),"unmarked_2a":[the numbers of the Section II 2A lines with neither Yes nor No marked],'
  + '"unmarked_2b":[the same for the 2B retrofit lines],"iii":[the checked Section III boxes among "1B","1B(1)","1B(2)","1C","1D"; '
  + 'Section III 1A has no box: never list it]}.';
// THE SPQ'S DECEMBER 2026 REPRINT (Megan, 2026-12-17). C.A.R. kept "Revised 6/26" on it, so the footer cannot tell the printings
// apart; the reprint alone has "If yes, how many HOAs are there?" under 14B. An older printing with 14B Yes asks for the current SPQ.
const SPQ_FACTS_ADDON = '\n\nALSO, if a SELLER-SIGNED SPQ (C.A.R. Form SPQ) is among these pages, add to "key_answers" "spq_printing": '
  + '"dec-2026" when the line "If yes, how many HOAs are there?" is printed under 14B, "earlier" when 14B has no such line, '
  + 'and "spq_14b": the marked answer to 14B (any Homeowners\' Association with authority over the property): "yes", "no" or '
  + '"blank". Omit both when no seller-signed SPQ is among these pages.';
// The FHDS boxes are part of the review's plain facts (measured 2026-12-04 on two past deals, then switched on with them).
const reviewPrompt = () => ANSWER_REVIEW_PROMPT + (FACTS_REVIEW ? REVIEW_FACTS_ADDON + FHDS_FACTS_ADDON + SPQ_FACTS_ADDON : '');

const EMPTY_KEY_ANSWERS = { spq_7e: 'na', hoa_any_no: 'na', fire_clearance: 'na', fire_clearance_item: '', fhds: 'na', tds_section_iii: 'na', fhds_boxes: null, spq_printing: 'na', spq_14b: 'na' };

// ----------------------------------------------------------------------------
// IDENTIFY MEMOIZATION — the most expensive call in the pipeline, cached on content.
//
// identify() sends every document to Opus as a full PDF and reads it end to end (form IDs,
// revisions, the address, AND the key_answers cross-checks). The usage ledger for
// 2026-07-12..14 puts it at 48% of ALL spend: 19 calls, ~162k input tokens each, ~$0.85 a call.
//
// It also runs FIRST, before the renderer. So when the renderer was OOM-killed, Netlify
// retried the function from the top and identify was billed AGAIN — having already succeeded.
// One packet (attachments.zip) ran identify 12 times with a byte-identical 174,444-token
// payload between 07-13T23:41 and 07-14T01:23: $10.94 spent, ~$10.03 of it pure duplicate,
// 32% of the entire three-day bill, for zero additional output.
//
// The OOM is fixed, but the SHAPE of that failure is permanent: any crash downstream of
// identify re-bills identify. So memoize it on a hash of the document bytes. A retry, or a
// re-drop of the same packet, is then free. A genuinely new packet is unaffected.
//
// The key covers the model, the prompt and every document's name+bytes, so changing the
// prompt or the model invalidates the cache on its own — no manual bust needed. Every cache
// operation is swallowed on failure: a broken cache must never fail a disclosure run, it
// just means we pay for the call like before.
// v2: identify now also returns each form's seller signature date and seller name
// (see the historical-documents section). A v1 entry has neither, so it must not be
// reused - every undated form would read as current. The prompt text is hashed into
// the key as well, so this is belt and braces rather than the only guard.
const IDENTIFY_CACHE_VERSION = 'v2';

function identifyCacheKey(docs) {
  const h = crypto.createHash('sha256');
  h.update(IDENTIFY_CACHE_VERSION);
  h.update(MODEL);
  h.update(identifyPrompt());
  // Sorted, so the same packet keys the same regardless of document order (identifyForms
  // re-sorts by size internally, and upstream ordering is not guaranteed stable).
  const fingerprints = docs
    .map((d) => crypto.createHash('sha256').update(String(d.name || '')).update('\0').update(d.base64 || '').digest('hex'))
    .sort();
  for (const fp of fingerprints) h.update(fp);
  return `identify:${h.digest('hex')}`;
}

async function readIdentifyCache(key) {
  try {
    const store = getStore(blobsConfig(IDENTIFY_CACHE_STORE));
    return await store.get(key, { type: 'json' });
  } catch (err) {
    console.warn(`[disclosure-intake] identify cache read failed (non-fatal): ${err.message}`);
    return null;
  }
}

async function writeIdentifyCache(key, result) {
  try {
    const store = getStore(blobsConfig(IDENTIFY_CACHE_STORE));
    await store.setJSON(key, { ...result, cachedAt: new Date().toISOString() });
  } catch (err) {
    console.warn(`[disclosure-intake] identify cache write failed (non-fatal): ${err.message}`);
  }
}

async function identifyForms(docs) {
  const key = identifyCacheKey(docs);

  const cached = await readIdentifyCache(key);
  if (cached && Array.isArray(cached.forms) && cached.forms.length) {
    console.log(`[disclosure-intake] identify CACHE HIT (${key.slice(9, 21)}, cached ${cached.cachedAt}) — `
      + `skipped a ~$0.85 Opus call over ${docs.length} doc(s): ${cached.forms.map((f) => f.code || f.name).join(', ')}`);
    return { propertyAddress: cached.propertyAddress || '', forms: cached.forms, dropped: cached.dropped || [] };
  }

  const result = await identifyFormsUncached(docs);

  // Cache only a real, non-empty identification. An empty result means the model found
  // nothing or the size-shedding loop ran out of documents; caching that would make a bad
  // run permanent for this packet, and re-running an empty one is cheap by comparison.
  if (result && Array.isArray(result.forms) && result.forms.length) {
    await writeIdentifyCache(key, result);
    console.log(`[disclosure-intake] identify cached (${key.slice(9, 21)}) — a retry of this packet is now free`);
  } else {
    console.log('[disclosure-intake] identify returned no forms — NOT cached, so a re-run can still succeed');
  }
  return result;
}

async function identifyFormsUncached(docs) {
  // Backstop: Claude caps a request at ~32MB / 100 pages. If a large file (e.g. an
  // inspection report that slipped past the Zapier filter) makes the combined request
  // too large (413), drop the single biggest doc and retry, rather than failing the
  // whole run. Disclosures are small; the big outlier is almost always the non-disclosure.
  let working = docs.slice().sort((a, b) => (b.base64 || '').length - (a.base64 || '').length);
  const dropped = [];
  while (working.length) {
    const content = working.map((d) => ({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: d.base64 },
      title: d.name,
    }));
    content.push({ type: 'text', text: identifyPrompt() });
    try {
      // Form-ID + revision + address only now (the answer review is a separate pass),
      // so the output is small. Keep a comfortable ceiling for adaptive thinking over a
      // multi-form packet.
      const raw = await callClaude(content, 24000, docsNote('identify', working));
      const parsed = parseJson(raw);
      const forms = Array.isArray(parsed.forms) ? parsed.forms
        .map((f) => ({
          code: String(f.code || '').trim(), name: String(f.name || '').trim(), revision: String(f.revision || '').trim(), signed: String(f.signed || '').trim(), seller: String(f.seller || '').trim(),
          // Plain facts (PLAIN_FACTS): where the form sits, so a prior sale's copy is never reviewed.
          ...(f.document ? { document: String(f.document).trim() } : {}),
          ...(f.pages ? { pages: String(f.pages).trim() } : {}),
        }))
        .filter((f) => f.code || f.name) : [];
      // What identify actually RETURNED. Without this the ledger records that a costly
      // call happened and nothing about its output, so a bad identification is invisible
      // until a human spots a wrong "request from listing side" list days later.
      console.log(`[disclosure-intake] identify returned ${forms.length} form(s): ${forms.map((f) => f.code || f.name).join(', ') || '(none)'}`);
      return { propertyAddress: String(parsed.property_address || '').trim(), forms, dropped };
    } catch (err) {
      const tooLarge = isRequestTooLarge(err.message);
      if (tooLarge && working.length > 1) {
        const big = working.shift(); // largest, list is size-sorted descending
        dropped.push(big.name);
        console.warn(`[disclosure-intake] identify: request too large — dropping biggest doc "${big.name}" and retrying with ${working.length} doc(s)`);
        continue;
      }
      // Single doc that's too large to drop (e.g. a 455-page combined packet: under the 32MB
      // byte cap but over the 1M-token cap once rasterized). Rather than throw — which used to
      // discard the ENTIRE delivery, this delivery's other forms included — fall back to the
      // TEXT LAYER. Identify only needs form headers, revision stamps and the address, all of
      // which live in the text; sending text instead of rasterized pages is far cheaper AND
      // fits under the token cap. Only worthwhile for a real text layer, so it's guarded.
      if (tooLarge && working.length === 1) {
        const textForms = await identifyFormsFromText(working[0]).catch((e) => {
          console.warn(`[disclosure-intake] identify text-fallback failed for "${working[0].name}": ${e.message}`);
          return null;
        });
        if (textForms) {
          console.log(`[disclosure-intake] identify: text-layer fallback returned ${textForms.forms.length} form(s) for "${working[0].name}"`);
          return { propertyAddress: textForms.propertyAddress, forms: textForms.forms, dropped };
        }
      }
      throw err;
    }
  }
  return { propertyAddress: '', forms: [], dropped };
}

// Identify off the TEXT LAYER, for a document too large to send as rasterized pages under the
// 1M-token cap. Sends the extracted text (not images) so the whole packet fits. Returns null
// when the text layer is unusable (a scan), so the caller can decide what to do next.
async function identifyFormsFromText(doc) {
  const buf = Buffer.from(doc.base64 || '', 'base64');
  const texts = await pdfPageTexts(buf);
  if (!isTextLayerUsable(texts)) return null;   // scanned/garbled — text won't help identify
  const body = texts.map((p) => `--- PAGE ${p.num} ---\n${p.text}`).join('\n\n');
  const content = [{ type: 'text', text: `${IDENTIFY_PROMPT}\n\nDOCUMENT: ${doc.name}\nFULL TEXT LAYER BELOW:\n\n${body}` }];
  const raw = await callClaude(content, 24000, `identify-text | ${doc.name} (${texts.length}pp text)`);
  const parsed = parseJson(raw);
  const forms = Array.isArray(parsed.forms) ? parsed.forms
    .map((f) => ({ code: String(f.code || '').trim(), name: String(f.name || '').trim(), revision: String(f.revision || '').trim(), signed: String(f.signed || '').trim(), seller: String(f.seller || '').trim() }))
    .filter((f) => f.code || f.name) : [];
  return { propertyAddress: String(parsed.property_address || '').trim(), forms };
}

// ----------------------------------------------------------------------------
// Crisp-render answer review. Scanned packets have no text layer, so the model reads
// checkboxes from pixels; relying on Anthropic's internal PDF rasterization transposed
// adjacent Yes/No boxes. Instead we render the Q&A pages OURSELVES at high DPI and send
// sharp PNGs. Two stages: (A) render every page small + ask which pages carry seller-
// marked answers; (B) re-render only those pages large and run the answer review on the
// images. Falls back to the document-block path if rendering/classification yields nothing.
// ----------------------------------------------------------------------------
const QA_THUMB_SCALE = 0.7;                 // stage A: small thumbnails, just enough to classify
// stage B. Was 2.5, which renders ~1980px tall — but the API caps images at 1568px on the
// long edge and downscales anything bigger BEFORE the model sees it. So 2.5 bought no extra
// sharpness at all; it just cost memory (a factor in the OOM) and tokens. 1.9 lands at
// ~1505px: under the cap, so it reaches the model at full fidelity, un-downscaled.
const QA_HIRES_SCALE = 1.9;

const QA_MAX_RENDER_PAGES = 60;             // pages classified per window (thumbnail working-set cap)
const QA_MAX_REVIEW_PAGES = 150;            // hard cap on Q&A pages sent to the review; overflow logged, not dumped
const QA_MAX_BATCH_B64 = 18 * 1024 * 1024;  // keep each review request well under the 32MB cap
const QA_MAX_BATCH_IMAGES = 20;

const CLASSIFY_PROMPT =
  'These are page thumbnails from a California real estate disclosure delivery: one image per page, each preceded ' +
  'by its page number. Identify every page that contains SELLER-ANSWERED content, meaning a page where the seller ' +
  'marks Yes/No (or similar) checkboxes or fills in / handwrites answers or explanations. Those are the ' +
  'question-and-answer disclosure pages we must read closely. They include forms such as the TDS, SPQ and its ' +
  'addenda, ESD, CSPQ, SBSA, FHDS (Fire Hardening), the Residential Earthquake Hazards Report, the water heater / ' +
  'smoke / carbon monoxide statement, the lead-based paint disclosure (LPD), septic or well disclosures (SWPI), and ' +
  'solar questionnaires. Judge by the FUNCTIONAL test (does the seller mark or write answers on the page?), NOT by ' +
  'the form name, so you also catch Q&A pages whose form is not in that list. EXCLUDE pages that are purely ' +
  'informational or advisory text, provider Natural Hazard Disclosure (NHD) reports, booklets, the Agent Visual ' +
  'Inspection Disclosure (AVID) narrative, receipts, cover sheets, and signature-only pages. Respond with ONLY this ' +
  'JSON, no prose: {"qa_pages":[1,2,3]} listing the 1-indexed page numbers, in order.';

// ----------------------------------------------------------------------------
// STANDARD FONT DATA — the reason the audit reported filled fields as blank.
//
// pdf-parse points pdf.js at its standard fonts relative to its OWN module path
// (`new URL('legacy/build/standard_fonts/', <its module URL>)`). esbuild bundles
// pdf-parse into the function, which rewrites that path to the build output dir, where
// standard_fonts/ does not exist. pdf.js then has NO standard font data.
//
// Fonts EMBEDDED in a PDF still draw. Fonts that are NOT embedded (the standard 14 —
// Helvetica, Times, Courier) draw as NOTHING. On the C.A.R. disclosures the blank form is
// embedded (HelveticaWorld, ZDingbats) but EVERY seller-entered value is
// Helvetica-BoldOblique, which is NOT embedded. So the Lambda renders a pristine blank
// TDS, hands it to the model, and the model truthfully reports "left blank". It never
// reproduces on a Mac, which supplies Helvetica itself.
//
// Fixing this via netlify.toml `external_node_modules` was tried and CRASHED the function
// (native canvas binding stops being bundled; silent death ~52s in, no error logged). So
// resolve it here instead, through pdfjs-dist — which IS external, so its standard_fonts/
// really exists on disk in the Lambda. Falls back to undefined (previous behaviour) if it
// cannot be resolved, so a bad path can never take the pipeline down.
let STANDARD_FONT_DATA_URL;
try {
  const path = require('path');
  const pdfjsPkg = require.resolve('pdfjs-dist/package.json');
  const dir = path.join(path.dirname(pdfjsPkg), 'standard_fonts') + path.sep;
  STANDARD_FONT_DATA_URL = require('fs').existsSync(dir) ? dir : undefined;
  console.log(`[disclosure-intake] standardFontDataUrl = ${STANDARD_FONT_DATA_URL || 'NOT FOUND — non-embedded fonts will render blank'}`);
} catch (err) {
  console.warn(`[disclosure-intake] could not resolve pdfjs standard_fonts: ${err.message}`);
}

// Render pages of a PDF to PNG base64 via pdf-parse. scale multiplies the 72dpi base;
// maxPages caps render work. Returns [{ pageNumber, base64 }].
// ----------------------------------------------------------------------------
// CHUNKED RENDERING — why this is not one big getScreenshot() call any more.
//
// It used to render every page of a document in ONE call and hold the whole result in
// memory. That fitted inside the 1GB Lambda only because pdf.js had NO standard font data
// and was silently skipping the non-embedded fonts (i.e. only because of the bug). The
// moment standardFontDataUrl resolved and pdf.js actually loaded and rasterised those
// fonts, a 46-page render blew the ceiling and the function was OOM-killed mid-render:
// no stack, no error, just `Duration:` and a retry. Three retries, three kills.
//
// So: render at most RENDER_CHUNK_PAGES pages per parser, then destroy the parser to free
// its canvases before the next chunk. `partial` renders exactly the pages asked for, so we
// never rasterise a page we do not need.
//
// Chunk size measured against a real 80-page packet (peak RSS, 1GB Lambda ceiling):
//   all pages in one parser (the old code) → 1148MB  ← the OOM, reproduced
//   chunks of 8                            →  770MB
//   chunks of 4                            →  670MB  ← here: ~350MB headroom, costs ~0.5s
//   chunks of 2                            →  645MB  (diminishing returns, slower)
// NOTE the peak lands in the THUMBNAIL pass, not the hi-res one: 60 thumbnails are only
// ~15MB of PNG but pdfjs's own working set is what climbs. So chunk size — not
// QA_HIRES_SCALE — is the lever that actually governs whether this function survives.
const RENDER_CHUNK_PAGES = 4;

async function renderPagesAsImages(buffer, pageNumbers, scale) {
  const out = [];
  const s = (typeof scale === 'number' && scale > 0) ? scale : 1.0;
  for (let i = 0; i < pageNumbers.length; i += RENDER_CHUNK_PAGES) {
    const chunk = pageNumbers.slice(i, i + RENDER_CHUNK_PAGES);
    const parser = new PDFParse({
      data: new Uint8Array(buffer),
      CanvasFactory,
      ...(STANDARD_FONT_DATA_URL ? { standardFontDataUrl: STANDARD_FONT_DATA_URL } : {}),
    });
    try {
      const result = await parser.getScreenshot({ scale: s, partial: chunk });
      for (const p of (result.pages || [])) {
        if (p.data) out.push({ pageNumber: p.pageNumber, base64: Buffer.from(p.data).toString('base64') });
      }
    } finally {
      await parser.destroy();   // frees the canvases before the next chunk
    }
  }
  return out;
}

// Count pages with pdfjs, NOT pdf-lib.
//
// This used to be `PDFDocument.load(buffer).getPageCount()`. pdf-lib THROWS on PDFs with
// corrupt object refs ("Expected instance of PDFDict, but got instance of undefined") — and
// real seller-disclosure packets have them routinely (same corruption class as the RPA
// `Invalid object ref` packets in CLAUDE.md §4c). One in six of the packets on hand does it.
//
// The throw was caught upstream in reviewAnswers(), so it never crashed — it did something
// worse. The doc silently contributed ZERO images, and the review fell back to the
// document-block path: the very path whose blank-looking renders produce the bogus
// "left blank" flags this crisp-image renderer exists to eliminate. So the packets that most
// need crisp rendering were precisely the ones that never got it, quietly.
//
// pdfjs tolerates the corruption and reads these files fine (the 80-page packet pdf-lib
// choked on counts and renders correctly). It's already our renderer, so this also drops a
// dependency rather than adding one.
async function pdfPageCount(buffer) {
  const parser = new PDFParse({
    data: new Uint8Array(buffer),
    CanvasFactory,
    ...(STANDARD_FONT_DATA_URL ? { standardFontDataUrl: STANDARD_FONT_DATA_URL } : {}),
  });
  try {
    const info = await parser.getInfo();
    return Number(info.total) || 0;
  } finally {
    await parser.destroy();
  }
}

// C.A.R. forms stamp a "(PAGE m OF n)" footer into the text layer of every page: page m of an
// n-page form. That footer is a deterministic map of each form's page span, and we use it to make
// the nondeterministic Q&A classifier LOSSLESS at the form level. classifyQAPages can drop a page
// of a form it otherwise selected (see the coin-flip note above); when it does, the review pass
// sees a form with a page missing and either raises a FALSE "section missing" flag or, worse, a
// silent miss. Completing each selected form from its footers means the whole form always reaches
// review, so it is read as it actually is — no phantom-missing page, no manual-verify punt.

// Only forms up to this many pages are auto-completed. TDS(3), SPQ(5), FHDS(2), the water-heater/
// smoke statement, the Residential Earthquake Hazards report and the like are all well under it.
// The cap stops a stray selection inside a long advisory (the 15-page SBSA, a multi-page booklet)
// from dragging its whole span into the hi-res review. It mirrors QA_REVIEW_ALL_MAX_PAGES: a form
// small enough to review whole is small enough to complete.
const FORM_BACKFILL_MAX_PAGES = 12;

// Parse the "(PAGE m OF n)" footer on every page. Returns Map<pageNumber, { m, n }>.
// Text-layer only: a scanned page carries no footer text, so it simply won't appear in the map and
// backfill is a no-op for it (behaviour identical to before this existed). Never throws — on a
// corrupt/unreadable PDF it returns an empty map and the caller keeps the classifier's own output.
async function pdfFormSpans(buffer) {
  const spans = new Map();
  let parser;
  try {
    parser = new PDFParse({
      data: new Uint8Array(buffer),
      CanvasFactory,
      ...(STANDARD_FONT_DATA_URL ? { standardFontDataUrl: STANDARD_FONT_DATA_URL } : {}),
    });
    const r = await parser.getText();
    for (const page of (r.pages || [])) {
      const num = Number(page.num);
      if (!Number.isInteger(num) || num < 1) continue;
      // Footers render at the bottom, so the LAST "PAGE m OF n" in the page text is the form
      // footer, not a stray body-text mention. Some footers use a non-breaking space ( ).
      const text = String(page.text || '').replace(/\u00a0/g, ' ');
      const matches = [...text.matchAll(/\(?\s*PAGE\s+(\d+)\s+OF\s+(\d+)\s*\)?/gi)];
      if (!matches.length) continue;
      const last = matches[matches.length - 1];
      const m = parseInt(last[1], 10);
      const n = parseInt(last[2], 10);
      if (Number.isInteger(m) && Number.isInteger(n) && m >= 1 && n >= 1 && m <= n) {
        spans.set(num, { m, n });
      }
    }
  } catch (err) {
    console.warn(`[disclosure-intake] pdfFormSpans: could not read footers (${err.message}); backfill skipped`);
    return new Map();
  } finally {
    if (parser) { try { await parser.destroy(); } catch { /* ignore */ } }
  }
  return spans;
}

// Expand the classifier's selected pages so every form that had ANY page selected becomes
// page-complete. Deterministic; adds only the missing pages of already-selected forms, each anchored
// by its own footer, and caps per-form length at FORM_BACKFILL_MAX_PAGES so a long advisory can't
// balloon the review. Returns { pages, added } — added is the newly-included page numbers, for logs.
function backfillFormPages(qaNums, spans, pageCount) {
  const before = new Set(qaNums);
  const keep = new Set(qaNums);
  for (const p of qaNums) {
    const span = spans.get(p);
    if (!span || span.n > FORM_BACKFILL_MAX_PAGES) continue;
    const first = p - (span.m - 1);
    const last = p + (span.n - span.m);
    if (first < 1 || last > pageCount) continue;   // footer disagrees with the real page count; don't guess
    for (let q = first; q <= last; q++) keep.add(q);
  }
  const pages = [...keep].sort((a, b) => a - b);
  const added = pages.filter((p) => !before.has(p));
  return { pages, added };
}

// ----------------------------------------------------------------------------
// PATH A — text-layer-driven Q&A page selection.
//
// The old flow rendered thumbnails of only the FIRST QA_MAX_RENDER_PAGES(60) pages and asked a
// nondeterministic classifier which carry seller answers. On a 455-page combined packet that is
// blind to 87% of the document, and when the classifier returned nothing it fell back to shipping
// the WHOLE pdf as a document block — the 1.1M-token request that 400'd and sank this delivery.
//
// Almost every real seller-disclosure packet has a readable text layer (measured: 427/455 pages
// on the packet that failed), and every C.A.R. Q&A form stamps its CODE into a "(CODE PAGE m OF n)"
// footer. So we can pick the Q&A pages deterministically from the text, across the WHOLE document,
// with no classifier coin-flip and no whole-pdf dump. When the text layer is NOT usable (a scan, a
// font-broken Docusign export) we fall back to the windowed image classifier (Path B).
//
// Design bias: INCLUSION. A false positive costs one extra rendered page that the review reads and,
// finding no seller answer, flags nothing. A false negative is a Q&A page the buyer signs that was
// never audited. So when in doubt, include.
// ----------------------------------------------------------------------------

// Seller Q&A form CODES — the seller marks Yes/No or writes answers/explanations on these. The
// footer code (e.g. "TDS PAGE 2 OF 3", "(SPQ PAGE 1 OF 4)") is the deterministic signal.
const QA_FORM_CODES = new Set(['TDS', 'SPQ', 'SPQA', 'ESD', 'CSPQ', 'FHDS', 'LPD', 'WCMD', 'WHSD', 'SFLS', 'SWPI', 'SPI', 'REHS', 'CSD']);
// Advisory / informational / report forms — NOT seller Q&A. Excluded from the answer review even
// when their prose happens to mention a Q&A form or the word "aware" (the 15-page SBSA discusses
// earthquakes, wildfire, wells; the DIA describes the TDS). Excluding by CODE, not by prose, is what
// keeps those out. Confirmed with the owner: exclude advisories to hold cost down.
const ADVISORY_FORM_CODES = new Set(['DIA', 'SBSA', 'AVID', 'CCPA', 'DSDT', 'WFDA', 'WFA', 'AAA', 'MCA', 'RCSD', 'BIA', 'NHD', 'WHZ']);
// Seller Q&A forms that lack a standard C.A.R. footer code — matched by their TITLE, anchored to the
// top of the page so advisory prose deeper down can't trip them. The Residential Earthquake Hazards
// report is the canonical one: no footer, a Yes/No/Don't-Know grid that doesn't read as dense
// "Yes No" text, so a pure code+answer selector silently drops it.
const QA_TITLE_PATTERNS = [
  /RESIDENTIAL EARTHQUAKE (HAZARDS|RISK) DISCLOSURE/i,
  /EARTHQUAKE RISK DISCLOSURE STATEMENT/i,
  /WATER HEATER AND SMOKE DETECTOR STATEMENT OF COMPLIANCE/i,
  /SOLAR (POWER|ENERGY|SYSTEM) (DISCLOSURE|QUESTIONNAIRE|LEASE)/i,
];

// Extract the text layer per page: [{ num, text }] sorted by page, non-breaking spaces normalized.
// Never throws — returns [] on a corrupt/scanned PDF so callers fall through to the image path.
async function pdfPageTexts(buffer) {
  let parser;
  try {
    parser = new PDFParse({
      data: new Uint8Array(buffer),
      CanvasFactory,
      ...(STANDARD_FONT_DATA_URL ? { standardFontDataUrl: STANDARD_FONT_DATA_URL } : {}),
    });
    const r = await parser.getText();
    return (r.pages || [])
      .map((p) => ({ num: Number(p.num), text: String(p.text || '').replace(/ /g, ' ') }))
      .filter((p) => Number.isInteger(p.num) && p.num >= 1)
      .sort((a, b) => a.num - b.num);
  } catch (err) {
    console.warn(`[disclosure-intake] pdfPageTexts: text layer unreadable (${err.message})`);
    return [];
  } finally {
    if (parser) { try { await parser.destroy(); } catch { /* ignore */ } }
  }
}

// Is the text layer usable, or is this a scan / font-broken export whose getText() is garbage?
// A Docusign-flattened packet can have a "text layer" that extracts as control characters (no
// ToUnicode map). Require a solid majority of pages to carry real words before trusting Path A.
function isTextLayerUsable(texts) {
  if (!texts || !texts.length) return false;
  const readable = texts.filter((p) => (p.text.match(/[A-Za-z]{4,}/g) || []).length >= 10).length;
  return readable >= 0.6 * texts.length;
}

// Longest a C.A.R. seller Q&A form runs, used to tell a FORM footer ("FHDS PAGE 1 OF 2")
// from a DOCUMENT footer ("PAGE 2 OF 38" on a 38-page NHD report). 8 is comfortably
// above the longest real one (SPQ at 4-6 pages) and far below any vendor report.
const MAX_FORM_SPAN_PAGES = 8;

// The last "(PAGE m OF n)" on a page is the form footer (earlier ones are body-text mentions).
function pageSpanOf(text) {
  const ms = [...text.matchAll(/\(?\s*PAGE\s+(\d+)\s+OF\s+(\d+)\s*\)?/gi)];
  if (!ms.length) return null;
  const last = ms[ms.length - 1];
  const m = parseInt(last[1], 10);
  const n = parseInt(last[2], 10);
  return (Number.isInteger(m) && Number.isInteger(n) && m >= 1 && n >= 1 && m <= n) ? { m, n } : null;
}

// Form CODE from a page's footer. Handles the two real footer shapes — "(TDS PAGE 2 OF 3)" (code
// inside the paren) and "FHDS REVISED 6/25 (PAGE 1 OF 2)" (code before REVISED) — plus the title
// line "C.A.R. Form <CODE>". Returns null when no code is printed (non-C.A.R. or footerless page).
function formCodeOf(text) {
  const a = text.match(/\(\s*([A-Z]{2,6})\s+PAGE\s+\d+\s+OF\s+\d+/i);
  if (a) return a[1].toUpperCase();
  const b = [...text.matchAll(/\b([A-Z]{2,6})\s+REVISED\b/gi)];
  if (b.length) return b[b.length - 1][1].toUpperCase();
  const c = text.match(/C\.?A\.?R\.?\s+Form\s+([A-Z]{2,6})/i);
  if (c) return c[1].toUpperCase();
  return null;
}

const isOverflowAddendum = (text) => /TEXT OVERFLOW ADDENDUM/i.test(text);        // carries seller explanations
const hasSellerAwareQuestion = (text) => /ARE YOU\s*\(?\s*SELLER\)?\s*AWARE/i.test(text);
const hasQaTitle = (text) => QA_TITLE_PATTERNS.some((re) => re.test(text.slice(0, 140)));

// Choose the Q&A pages to audit from the text layer. Returns { usable, pages, selection }.
// usable=false means the text layer can't be trusted → caller runs Path B (image classifier).
/**
 * THE EARTHQUAKE GUIDE BOOKLET IS NOT A SELLER'S FORM (100 Example Ave, 2026-10-02).
 *
 * The "Homeowner's Guide to Earthquake Safety" prints a BLANK Residential
 * Earthquake Risk Disclosure Statement as one of its pages, followed by one
 * explanation chapter per item ("Item 1 Is your water heater braced..."). The
 * text picker read the blank statement as a Q&A page and every chapter as a
 * seller-answered question, took pages 13-24 of the 39-page booklet, and the
 * review chased the listing agent for all 11 items "left unanswered" - while
 * the filled, separately delivered statement sat in the other batch with 0
 * flags. Same trap as the vendor-bundled blank FHDS.
 *
 * The booklet is recognised by its RUNNING HEADER on many pages: the filled
 * statement carries that header too, but on one page, so it is never mistaken
 * for the booklet, and a seller packet that bundles the booklet only loses the
 * booklet's own pages. The chapters are never reviewed. The booklet's statement
 * page is reviewed only when it is the ONLY copy of the statement in the
 * delivery - an agent can fill it in place - and skipped when a separate copy
 * exists (opts.skipBookletStatement, decided across the whole delivery).
 */
const RX_EQ_GUIDE_HEADER = /HOMEOWNER['\u2019]?S\s+GUIDE\s+TO\s+EARTHQUAKE\s+SAFETY/i;
const EQ_BOOKLET_MIN_HEADER_PAGES = 5;
const isEqStatementPage = (t) => /Residential\s+Earthquake\s+Risk\s+Disclosure\s+Statement/i.test(t || '')
  && /Answer\s+these\s+questions\s+to\s+the\s+best\s+of\s+your\s+knowledge/i.test(t || '');

/** The booklet's page runs: header pages clustered with gaps of at most 2 pages, 5+ header pages each. */
function eqBookletRuns(texts) {
  const hdr = (texts || []).filter((p) => RX_EQ_GUIDE_HEADER.test(p.text || '')).map((p) => p.num).sort((a, b) => a - b);
  const runs = [];
  let cur = null;
  for (const n of hdr) {
    if (cur && n - cur.end <= 3) { cur.end = n; cur.count++; } else { cur = { start: n, end: n, count: 1 }; runs.push(cur); }
  }
  return runs.filter((r) => r.count >= EQ_BOOKLET_MIN_HEADER_PAGES);
}

/** Where the earthquake statement sits: the booklet's (blank) copy, and any copy outside a booklet. */
function eqStatementLayout(texts) {
  const runs = eqBookletRuns(texts);
  const inBooklet = (n) => runs.some((r) => n >= r.start && n <= r.end);
  const statementPages = (texts || []).filter((p) => isEqStatementPage(p.text)).map((p) => p.num);
  return {
    runs,
    inBooklet,
    bookletStatementPages: statementPages.filter(inBooklet),
    standaloneStatementPages: statementPages.filter((n) => !inBooklet(n)),
  };
}

/**
 * THE SELLER'S OWN ADDENDUM (100 Example Ave, 2026-10-29). Not a C.A.R. form: a
 * typed "Addendum to the Transfer Disclosure Statement and Seller's Property
 * Questionnaire" carrying every "see addendum" explanation. The picker knew
 * C.A.R. forms, the Text Overflow Addendum and question pages, so it took page
 * 11 of the three and left 9-10; the review then asked the seller to explain
 * ten answers the addendum already explained. Recognised by its HEADING only
 * (the first lines), so a TDS that says "see addendum" in its body does not
 * count. Over-inclusion costs one page the review finds nothing on.
 */
const RX_SELLER_ADDENDUM_HEAD = /\b(?:addendum|explanations?)\b.{0,80}?\b(?:transfer\s+disclosure|seller['\u2019]?s?\s+property\s+questionnaire|TDS|SPQ|disclosures?)\b|\b(?:TDS|SPQ|seller['\u2019]?s?)\s*(?:\/\s*(?:TDS|SPQ)\s*)?(?:disclosure\s+)?(?:addendum|explanations?)\b/i;
/*
...AND BY ITS ITEM LINES (2026-11-24). "Addendum to the Seller
  Questionnaire (C.AR. Form SPG, Revised 6/26)": no "Property", a typo'd "SPG",
  a "C.A.R. Form" in the heading (which used to disqualify it), a text layer
  that reads "Ques=onnaire", and pages 2-3 with no heading at all ("5. SPG
  7D"). Only page 12 was picked and the review asked for seven explanations
  the addendum already gave. Now: a page whose lines are keyed "SPQ 7A" /
  "SPG 5B" / "TDS C2" is the seller's addendum, unless it is a real C.A.R.
  page (which carries a "PAGE m OF n" footer).
*/
const RX_ADDENDUM_ITEM_LINE = /^\s*(?:\d{1,2}[.)]\s*)?(?:SP[QG]|TDS)\s*#?\s*(?:\d{1,2}\s*[A-Z]{1,4}|[A-Z]\s*\d{1,2})\b/im;
const RX_ADDENDUM_TO_SELLER = /\baddendum\s+to\s+(?:the\s+)?(?:seller|transfer|TDS|SPQ)/i;
function isSellerAddendum(text) {
  const t = String(text || '');
  const head = t.slice(0, 300).replace(/\s+/g, ' ');
  const carPage = /\(?\s*PAGE\s+\d+\s+OF\s+\d+\s*\)?/i.test(t) && /C\.?A\.?R\.?\s+Form/i.test(t);
  if (carPage) return false;
  if (RX_ADDENDUM_TO_SELLER.test(head)) return true;
  // THE 7F LIST (2026-11-24): "List of Improvements and Permits (Pursuant to Cal. Civ. Code
  // § 1102.6h)" is what SPQ 7F's "See attached" points to; skipped, the review said no attachment existed.
  if (/\blist\s+of\s+improvements\b|\bimprovements\s+and\s+permits\b|\b1102\.6\s*h\b/i.test(head)) return true;
  if (RX_SELLER_ADDENDUM_HEAD.test(head) && !/C\.?A\.?R\.?\s+Form/i.test(head)) return true;
  return RX_ADDENDUM_ITEM_LINE.test(t);
}

/**
 * IS THIS WHOLE FILE AN ADDENDUM THAT EXPLAINS OTHER FORMS? (Megan, 2026-12-11.)
 * Judged by what the pages say, never by the file name: the seller's own typed
 * addendum, a Text Overflow Addendum or an ADM. Sellers often add no item
 * numbers, so the review has to read it beside the form it explains. A file
 * that also holds a seller question form (a combined packet) is not one.
 */
const ADDENDUM_FORM_CODES = new Set(['ADM', 'TOA']);
const EXPLANATION_SHEET_MAX_PAGES = 8;
function isAddendumFile(pageTexts) {
  const pages = (pageTexts || []).map((t) => String(t || ''));
  if (!pages.length || pages.length > EXPLANATION_SHEET_MAX_PAGES) return false;
  const explains = (t) => isSellerAddendum(t) || isOverflowAddendum(t) || ADDENDUM_FORM_CODES.has(formCodeOf(t));
  const isQuestionForm = (t) => !explains(t) && QA_FORM_CODES.has(formCodeOf(t));
  return pages.some(explains) && !pages.some(isQuestionForm);
}

/** The same question asked of a form identify listed: ADM, TOA, APD, or a seller's own addendum to the TDS/SPQ. */
function isAddendumForm(f) {
  const code = String((f && f.code) || '').trim().toUpperCase();
  if (/^(ADM|TOA|APD)$/.test(code)) return true;
  if (QA_FORM_CODES.has(code)) return false;
  return /\b(?:SPQ|TDS)\b.*\bADDENDUM\b|\bADDENDUM\b.*\b(?:SPQ|TDS)\b/.test(code.replace(/[-_]/g, ' '))
    || RX_ADDENDUM_TO_SELLER.test(String((f && f.name) || ''));
}

function selectQAPagesFromText(texts, pageCount, opts = {}) {
  if (!isTextLayerUsable(texts)) return { usable: false, pages: [], selection: '' };
  const byNum = new Map(texts.map((p) => [p.num, p.text]));
  const include = new Set();
  const why = new Map();
  const mark = (n, reason) => { if (n >= 1 && n <= pageCount && !include.has(n)) { include.add(n); why.set(n, reason); } };

  for (const { num, text } of texts) {
    const code = formCodeOf(text);
    if (code && ADVISORY_FORM_CODES.has(code) && !hasQaTitle(text)) continue;   // advisory/report: skip
    if (code && QA_FORM_CODES.has(code)) mark(num, code);
    else if (hasQaTitle(text)) mark(num, 'title');
    else if (isOverflowAddendum(text)) mark(num, 'overflow');
    else if (isSellerAddendum(text)) mark(num, 'addendum');
    else if (hasSellerAwareQuestion(text)) mark(num, 'answer');
  }

  // Complete each coded form INSTANCE from its own "(PAGE m OF n)" footer.
  //
  // pageSpanOf has existed since this selector was written and was NEVER CALLED, so a multi-page
  // Q&A form was only ever as complete as the pages that independently matched a code. Both FHDS
  // pages happen to stamp "FHDS REVISED" in their footer, so it has not bitten yet. It will: a
  // continuation page with a damaged text layer, or a footer shape formCodeOf does not know, drops
  // out in silence and the form is then judged on half its pages. Ruling Section 2 complete or
  // incomplete while holding only page 2 of 2 is precisely the false-blank failure this file has
  // already been bitten by once, and the review has no way to know a page is missing.
  //
  // Extends only to pages carrying the SAME code or NO code at all. A page that announces a
  // different form IS a different form, however its neighbour's span reads. Over-inclusion costs
  // one rendered page the review finds nothing on, which is the stated bias of this whole selector.
  //
  // THE CAP IS NOT OPTIONAL. pageSpanOf reads any "(PAGE m OF n)" it finds, and a
  // vendor report's footer is DOCUMENT-level: the NHD Report stamps "PAGE 2 OF 38".
  // Without the cap that computes a 38-page span and marks nearly the whole report,
  // which took NHD Report.pdf from 4 selected pages to 34 on 2026-09-15 — 30 extra
  // hi-res renders and a 3-batch answer review, on every delivery. C.A.R. Q&A forms
  // are short (TDS 3pp, SPQ 4-6, FHDS 2, LPD 2, SFLS 2), so a span longer than this
  // is a document footer, not a form.
  for (const n of [...include]) {
    const code = why.get(n);
    if (!code || !QA_FORM_CODES.has(code)) continue;
    const span = pageSpanOf(byNum.get(n) || '');
    if (!span || span.n > MAX_FORM_SPAN_PAGES) continue;
    const first = n - (span.m - 1);
    for (let j = first; j <= first + (span.n - 1); j++) {
      if (j < 1 || j > pageCount || include.has(j)) continue;
      const jc = formCodeOf(byNum.get(j) || '');
      if (jc && jc !== code) continue;
      mark(j, code);
    }
  }

  // Footerless Q&A forms (title/answer matched) have no "(PAGE m OF n)" span to complete, so pull in
  // an immediately-adjacent continuation page — but only a blank/continuation page, never one that is
  // clearly its own titled form or an advisory. This is what recovers the earthquake report's second
  // page without dragging a neighboring advisory into the review.
  for (const n of [...include]) {
    if (why.get(n) !== 'title' && why.get(n) !== 'answer' && why.get(n) !== 'addendum') continue;
    for (const j of [n - 1, n + 1]) {
      if (j < 1 || j > pageCount || include.has(j)) continue;
      const t = byNum.get(j) || '';
      const jc = formCodeOf(t);
      if (jc && (ADVISORY_FORM_CODES.has(jc) || QA_FORM_CODES.has(jc))) continue;
      if (/C\.?A\.?R\.?\s+Form/i.test(t)) continue;
      mark(j, 'neighbor');
    }
  }

  // The earthquake guide booklet: drop its chapters, and its blank statement
  // too when a separate copy is in the delivery. See RX_EQ_GUIDE_HEADER.
  let bookletNote = '';
  const eq = eqStatementLayout(texts);
  if (eq.runs.length) {
    const before = include.size;
    for (const n of [...include]) {
      if (!eq.inBooklet(n)) continue;
      const keep = eq.bookletStatementPages.includes(n) && !opts.skipBookletStatement && !eq.standaloneStatementPages.length;
      if (!keep) include.delete(n);
    }
    const dropped = before - include.size;
    if (dropped) {
      bookletNote = ` (earthquake guide booklet pp${eq.runs.map((r) => `${r.start}-${r.end}`).join(',')}: ${dropped} page(s) not reviewed`
        + `${eq.bookletStatementPages.length && (opts.skipBookletStatement || eq.standaloneStatementPages.length) ? ', its blank statement skipped because a separate copy is in this delivery' : ''})`;
    }
  }

  const pages = [...include].sort((a, b) => a - b);
  const selection = `text-driven ${pages.length}/${pageCount}pp [${pages.join(',') || 'none'}]${bookletNote}`;
  return { usable: true, pages, selection };
}

// Render every page (up to maxPages). Kept for callers that want the whole document.
async function renderAllPagesAsImages(buffer, scale, maxPages) {
  const count = await pdfPageCount(buffer);
  if (!count) return [];
  const total = Math.min(count, maxPages || count);
  const pages = Array.from({ length: total }, (_, i) => i + 1);
  return renderPagesAsImages(buffer, pages, scale);
}

// A document this size or smaller skips the classifier entirely and has EVERY page reviewed.
//
// WHY: classifyQAPages is a model call, and it is NOT deterministic. Measured on one 46-page
// file, same prompt, three runs: [26,27,29,30,31,32,33,37,38,39,40] / [26,27,29,30,31,32,33,37,38]
// / [26,27,29,30,31,32,33,37,38]. Pages 39-40 were audited once and silently skipped twice.
// Which pages get audited is a coin flip.
//
// That gamble was survivable while an unseen page produced a FALSE FLAG (loud, a human caught
// it). It stopped being survivable once the prompt was scoped to forbid flagging pages it cannot
// see: now an unseen page produces SILENCE. On 8 Willow Way the TDS Section C page never reached
// the model, so C2/C12/C13/C14 — all four marked Yes with a blank explanation line — drew no flag
// at all. A silent miss on a document a buyer signs is worse than a false flag.
//
// The classifier exists to avoid rendering 60 pages of a big combined packet. It has no business
// gambling on a 3-page TDS. So for a small single-form PDF, review every page: deterministic, and
// CHEAPER (it also drops a classify call). Big packets still classify, but now record what was
// skipped, so a miss can never be silent again.
const QA_REVIEW_ALL_MAX_PAGES = 12;

// Stage A: ask the model which page numbers carry seller-answered content.
async function classifyQAPages(thumbs, label = '') {
  const content = [];
  for (const t of thumbs) {
    content.push({ type: 'text', text: `Page ${t.pageNumber}:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: t.base64 } });
  }
  content.push({ type: 'text', text: CLASSIFY_PROMPT });
  const raw = await callClaude(content, 8000, `classify | ${label || 'doc'} | ${thumbs.length} page thumb(s)`, { effort: 'medium' });
  const parsed = parseJson(raw);
  return Array.isArray(parsed.qa_pages)
    ? parsed.qa_pages.map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n >= 1)
    : [];
}

// Render one document's Q&A pages to crisp PNGs (stage A classify + stage B hi-res).
// Returns [] when the doc has no Q&A pages (e.g. an NHD report or booklet).
// Returns { images, selection } — selection is a one-line human-readable record of WHICH pages
// were reviewed and which were skipped, so it can be carried into the usage ledger.
// PATH B: windowed image classification across the WHOLE document. Used only when the text layer
// is unusable (a scan, a font-broken export). Renders thumbnails QA_MAX_RENDER_PAGES at a time,
// classifies each window, drops the thumbnails, and accumulates the Q&A page numbers — so a big
// scanned packet is covered end to end instead of only its first 60 pages, with memory bounded to
// one window at a time (the OOM lever is thumbnail working-set, see RENDER_CHUNK_PAGES).
async function classifyQAPagesWindowed(buffer, pageCount, name, only = null) {
  const qa = new Set();
  // `only`: classify just these pages (the scanned pages of a mixed document).
  const all = only || Array.from({ length: pageCount }, (_, i) => i + 1);
  for (let w = 0; w < all.length; w += QA_MAX_RENDER_PAGES) {
    const windowPages = all.slice(w, w + QA_MAX_RENDER_PAGES);
    let thumbs = await renderPagesAsImages(buffer, windowPages, QA_THUMB_SCALE);
    if (!thumbs.length) continue;
    const label = `${name} pp${windowPages[0]}-${windowPages[windowPages.length - 1]}`;
    const picked = await classifyQAPages(thumbs, label);
    thumbs = null;   // free the window before the next one
    for (const n of picked) if (n >= 1 && n <= pageCount) qa.add(n);
  }
  return [...qa].sort((a, b) => a - b);
}

// Pick the Q&A pages of ONE document and render them hi-res. Returns { images, selection, status }.
//   status 'ok'     — Q&A pages found and rendered
//   status 'no_qa'  — document genuinely has no seller Q&A pages (an RPA, an NHD report): nothing to
//                     audit, and critically NOT a reason to dump the whole PDF at the model
//   status 'failed' — could not read/render the document at all (logged loud, never silent)
/**
 * A PAGE WITH NO TEXT LAYER IS A SCAN, and on a scan the review is reading pen
 * marks. A past deal (2026-10-02): a wet-signed SPQ/TDS/FHDS scanned to PDF.
 * The review read 7A's Yes as 7B's (each item's boxes sit on its SECOND line),
 * called 6H a plain Yes when both boxes carry a mark, and said TDS Section III
 * was missing when the agent had completed and signed it. On digital pages the
 * text layer backs the selection and the footer spans; on a scan nothing does.
 * Pages under this many characters of text are treated as scanned.
 */
const SCAN_PAGE_TEXT_MIN = 150;
/*
  E-SIGNATURE STAMPS ARE NOT PAGE TEXT (2026-11-24). The SPQ and
  TDS arrived as flattened images whose only text was the signing platform's
  stamps ("BM-SIGNED 8f000... 11/23/26 04:58 PM PST Package ID: DFBB..."), 174
  characters: just over the scan line, so they were neither read as text nor
  sent to the image classifier, and the review never saw either form. A page's
  length is measured without those stamps.
*/
const RX_SIGN_STAMP_LINE = /^(?:.*\b(?:package|envelope|document|transaction)\s+id\b.*|.*-SIGNED\b.*|\s*[0-9a-f]{4,}\.{0,3}\s*|\s*\d{1,2}\/\d{1,2}\/\d{2,4}\s*|\s*\d{1,2}:\d{2}\s*(?:AM|PM)?\s*(?:P[SD]T|[A-Z]{3})?\s*|\s*[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4}\s*|.*\b(?:docusign|dotloop|authentisign|zipsign|signnow|skyslope)\b.*)$/gim;
function pageTextLen(text) {
  return String(text || '').replace(RX_SIGN_STAMP_LINE, '').replace(/\s+/g, '').length;
}

async function renderQAPageImages(buffer, name, opts = {}) {
  const pageCount = await pdfPageCount(buffer);
  let pageTexts = opts.texts || null;
  if (!pageCount) return { images: [], selection: `${name}: unreadable (0 pages)`, status: 'failed' };

  let qaNums = [];
  let selection;

  if (pageCount <= QA_REVIEW_ALL_MAX_PAGES) {
    // Small single-form PDF (a TDS, an SPQ, a one-page explanations addendum): review it all.
    // No classifier, so no coin flip, and nothing can be silently dropped.
    qaNums = Array.from({ length: pageCount }, (_, i) => i + 1);
    selection = `${name}: all ${pageCount}pp (classifier bypassed)`;
  } else {
    // PATH A — deterministic text-layer selection across the whole document. Preferred: no
    // classifier coin-flip, no per-page image cost just to decide, whole-document coverage.
    const texts = pageTexts || await pdfPageTexts(buffer);
    pageTexts = texts;
    const a = selectQAPagesFromText(texts, pageCount, opts);
    if (a.usable) {
      qaNums = a.pages;
      selection = `${name}: ${a.selection}`;
      /**
       * A MIXED DOCUMENT: MOSTLY DIGITAL, PART SCANNED. A past deal re-run
       * (2026-10-09) arrived as one 51-page PDF: a 36-page digital package plus
       * the 14-page wet-signed SPQ/TDS/FHDS scan. 70% of pages had text, so the
       * text layer was "usable" and the text selector picked 2 pages; the
       * scanned forms have no text, so it never saw them, and the review that
       * had found 7 items on 2026-10-02 found 0. The scanned pages now go
       * through the image classifier, as a wholly scanned file would.
       */
      // A textless page INSIDE the earthquake guide booklet is the booklet's own
      // (its blank statement, a figure). When a separate statement is in the
      // delivery it must not reach the image classifier either; see
      // markEqBookletStatements.
      const eqBook = opts.skipBookletStatement ? eqStatementLayout(texts) : null;
      const scanned = texts
        .filter((t) => pageTextLen(t.text) < SCAN_PAGE_TEXT_MIN)
        .map((t) => t.num)
        .filter((n) => n >= 1 && n <= pageCount && !qaNums.includes(n))
        .filter((n) => !(eqBook && eqBook.inBooklet(n)));
      if (scanned.length) {
        const picked = await classifyQAPagesWindowed(buffer, pageCount, name, scanned);
        if (picked.length) qaNums = [...new Set([...qaNums, ...picked])].sort((x, y) => x - y);
        selection += ` +scan-classified ${picked.length}/${scanned.length} scanned pp [${picked.join(',') || 'none'}]`;
      }
    } else {
      // PATH B — the text layer is a scan or font-broken, so classify from images instead, but in
      // windows across EVERY page rather than only the first 60 (which was blind to 87% of a
      // 455-page packet). Footer backfill still applies where footers exist.
      qaNums = await classifyQAPagesWindowed(buffer, pageCount, name);
      let backfilled = [];
      if (qaNums.length) {
        const spans = await pdfFormSpans(buffer);
        if (spans.size) {
          const r = backfillFormPages(qaNums, spans, pageCount);
          backfilled = r.added;
          qaNums = r.pages;
        }
      }
      selection = `${name}: image-classified ${qaNums.length}/${pageCount}pp [${qaNums.join(',') || 'none'}]`
        + (backfilled.length ? ` +backfill [${backfilled.join(',')}]` : '');
    }
  }

  /*
  THE SAFETY NET (2026-11-24): every page the delivery's map
    found to be a question-and-answer form (TDS, SPQ, FHDS, ...) is reviewed,
    whatever the picker above decided. The map had the SPQ at 37-41 and the
    TDS at 42-44; the picker read 3, 4, 9, 32, 33 and the email chased none of
    the TDS or SPQ answers.
  */
  if (Array.isArray(opts.mustPages) && opts.mustPages.length) {
    const added = opts.mustPages.filter((n) => n >= 1 && n <= pageCount && !qaNums.includes(n));
    if (added.length) {
      qaNums = [...qaNums, ...added].sort((x, y) => x - y);
      selection += ` +mapped Q&A forms [${added.join(',')}]`;
    }
  }

  // Pages decided across the whole delivery not to review (vendor copies of a
  // form whose real copy is its own file; see markEqBookletStatements).
  if (Array.isArray(opts.skipPages) && opts.skipPages.length) {
    const before = qaNums.length;
    qaNums = qaNums.filter((n) => !opts.skipPages.includes(n));
    if (qaNums.length < before) selection += ` -vendor copy [${opts.skipPages.join(',')}]`;
  }

  // Never send an unbounded page set to the review. A real Q&A set runs ~20-40 pages; a selection
  // far past that means a broken document, not a real audit. Cap it and log the overflow LOUD (so a
  // miss shows in the ledger) rather than risk a context-overflow 400 like the one that started this.
  if (qaNums.length > QA_MAX_REVIEW_PAGES) {
    const cut = qaNums.slice(QA_MAX_REVIEW_PAGES);
    console.warn(`[disclosure-intake] ${name}: ${qaNums.length} Q&A pages selected exceeds cap ${QA_MAX_REVIEW_PAGES}; `
      + `reviewing first ${QA_MAX_REVIEW_PAGES}, NOT auditing [${cut.join(',')}]`);
    selection += ` CAPPED — not audited [${cut.join(',')}]`;
    qaNums = qaNums.slice(0, QA_MAX_REVIEW_PAGES);
  }

  if (!qaNums.length) {
    console.log(`[disclosure-intake] ${name}: no seller Q&A pages found — nothing to answer-review`);
    return { images: [], selection, status: 'no_qa' };
  }

  // Render the Q&A pages straight from the original buffer. `partial` renders exactly these pages
  // and each one reports its own true pageNumber (no page-label drift from a filtered sub-PDF).
  const hi = await renderPagesAsImages(buffer, qaNums, QA_HIRES_SCALE);
  if (!hi.length) {
    console.warn(`[disclosure-intake] ${name}: selected ${qaNums.length} Q&A page(s) but NONE rendered — NOT audited`);
    return { images: [], selection: `${selection} RENDER FAILED`, status: 'failed' };
  }
  console.log(`[disclosure-intake] ${name}: rendered ${hi.length} Q&A page(s) hi-res (pages ${hi.map((p) => p.pageNumber).join(', ')})`);
  // Which rendered pages are scans. The short-file path never read the text, so
  // read it now; it is cheap next to the render.
  if (!pageTexts) {
    try { pageTexts = await pdfPageTexts(buffer); } catch (e) { pageTexts = []; }
  }
  const textLen = new Map((pageTexts || []).map((p) => [p.num, pageTextLen(p.text)]));
  const isScanned = (n) => (textLen.get(n) || 0) < SCAN_PAGE_TEXT_MIN;
  const scannedPages = hi.filter((p) => isScanned(p.pageNumber)).map((p) => p.pageNumber);
  if (scannedPages.length) {
    console.log(`[disclosure-intake] ${name}: ${scannedPages.length} rendered page(s) are scans with no text layer `
      + `(pages ${scannedPages.join(', ')}); their mark-reading findings go to VERIFY`);
  }
  return {
    images: hi.map((p) => ({
      name: `${name} qa-p${p.pageNumber}`, base64: p.base64, scanned: isScanned(p.pageNumber),
      text: ((pageTexts || []).find((t) => t.num === p.pageNumber) || {}).text || '',
    })),
    selection: scannedPages.length ? `${selection} [scanned: ${scannedPages.join(',')}]` : selection,
    status: 'ok',
  };
}

/**
 * A FORM AND ITS OVERFLOW PAGES ARE NEVER SPLIT ACROSS REVIEW REQUESTS.
 *
 * A past deal (2026-10-22, a Compass Glide packet): batching packed pages by
 * size alone and cut between the TDS (pp81-83) and its two Text Overflow
 * Addenda (pp84-85). The TDS was reviewed without its explanations, and every
 * "See overflow paragraph 1/2" became "the package has no TDS overflow
 * addendum" - five false chases. So pages are grouped into UNITS first: a
 * form's own pages (same document, consecutive) plus any overflow addendum
 * pages that directly follow it. Batches are cut between units; a unit is
 * only split when it alone is over the limit. Scanned pages are still batched
 * apart from digital ones (see SCAN_PAGE_TEXT_MIN).
 */
function reviewUnits(images) {
  const docOf = (img) => String(img.name || '').replace(/\s+qa-p\d+$/, '');
  const numOf = (img) => Number((String(img.name || '').match(/qa-p(\d+)$/) || [])[1] || 0);
  const units = [];
  let cur = null;
  for (const img of images) {
    const t = String(img.text || '');
    const doc = docOf(img);
    const n = numOf(img);
    const adjacent = cur && cur.doc === doc && n === cur.last + 1;
    const span = pageSpanOf(t);
    const startsForm = !isOverflowAddendum(t) && ((span && span.m === 1) || hasQaTitle(t));
    if (!adjacent || startsForm) {
      cur = { doc, last: n, images: [img] };
      units.push(cur);
    } else {
      cur.images.push(img);
      cur.last = n;
    }
  }
  return units.map((u) => u.images);
}

function packReviewBatches(qaImages) {
  const batches = [];
  for (const group of [qaImages.filter((img) => !img.scanned), qaImages.filter((img) => img.scanned)]) {
    let cur = [], curSize = 0;
    const flush = () => { if (cur.length) batches.push(cur); cur = []; curSize = 0; };
    for (const unit of reviewUnits(group)) {
      const unitSize = unit.reduce((t, img) => t + (img.base64 || '').length, 0);
      if (cur.length && (cur.length + unit.length > QA_MAX_BATCH_IMAGES || curSize + unitSize > QA_MAX_BATCH_B64)) flush();
      for (const img of unit) {
        const sz = (img.base64 || '').length;
        // Only a unit bigger than a whole batch is ever split.
        if (cur.length && (cur.length >= QA_MAX_BATCH_IMAGES || curSize + sz > QA_MAX_BATCH_B64)) flush();
        cur.push(img); curSize += sz;
      }
    }
    flush();
  }
  return batches;
}

// Parse the answer-review JSON into the { responseFlags, keyAnswers } shape callers expect.
function parseAnswerReview(raw, extraEntries = []) {
  const parsed = parseJson(raw);
  const responseFlags = Array.isArray(parsed.response_flags) ? parsed.response_flags
    .map((r) => ({
      form: String(r.form || '').trim(),
      item: String(r.item || '').trim(),
      issue: String(r.issue || '').trim(),
      discrepancy_type: String(r.discrepancy_type || '').trim().toLowerCase(),
      marked: String(r.marked || '').trim(),
      should_be: String(r.should_be || '').trim(),
      reason: String(r.reason || r.note || '').trim(),
      other_form: String(r.other_form || '').trim(),
      document: String(r.document || '').trim(),
      source: String(r.source || '').trim(),
      addendum_item: String(r.addendum_item || '').trim(),
      quote: String(r.quote || '').trim(),
      ...(r.seller_wrote ? { seller_wrote: String(r.seller_wrote).trim() } : {}),
      // Which review prompt raised it: 2 = addenda read by meaning (possible matches). Stored reviews from before have none.
      review_version: REVIEW_VERSION,
    }))
    .filter((r) => r.form || r.item || r.reason || r.other_form || r.document || r.source) : [];
  const addendumEntries = Array.isArray(parsed.addendum_entries) ? parsed.addendum_entries
    .map((e) => ({
      form: String(e.form || '').trim().toUpperCase(),
      item: String(e.item || '').trim(),
      text: String(e.text || '').trim(),
    }))
    .filter((e) => e.item) : [];
  const ka = parsed.key_answers || {};
  const keyAnswers = {
    spq_7e: String(ka.spq_7e || 'na').toLowerCase().trim(),
    hoa_any_no: String(ka.hoa_any_no || 'na').toLowerCase().trim(),
    fire_clearance: String(ka.fire_clearance || 'na').toLowerCase().trim(),
    fire_clearance_item: String(ka.fire_clearance_item || '').trim(),
    fhds: String(ka.fhds || 'na').toLowerCase().trim(),
    tds_section_iii: String(ka.tds_section_iii || 'na').toLowerCase().trim(),
    fhds_boxes: ka.fhds_boxes && typeof ka.fhds_boxes === 'object' ? ka.fhds_boxes : null,
    spq_printing: String(ka.spq_printing || 'na').toLowerCase().trim(),
    spq_14b: String(ka.spq_14b || 'na').toLowerCase().trim(),
  };
  return { responseFlags: validateAddendumFlags(responseFlags, [...addendumEntries, ...(extraEntries || [])]), keyAnswers, addendumEntries };
}

/**
 * The SPQ's printing and its 14B, from whichever read saw them. "dec-2026" wins over "earlier": the
 * new line is either printed or not, and a read that saw it was looking at it.
 */
function mergeSpqPrinting(acc, next) {
  if (!next) return acc;
  const p = String(next.spq_printing || 'na');
  if (p === 'dec-2026' || (p === 'earlier' && (!acc.spq_printing || acc.spq_printing === 'na'))) acc.spq_printing = p;
  if ((!acc.spq_14b || acc.spq_14b === 'na') && next.spq_14b && next.spq_14b !== 'na') acc.spq_14b = next.spq_14b;
  return acc;
}

// The entry a sub-item would be explained under, as the addendum numbers them: the SPQ numbers at
// the ITEM level ("7A" -> 7, "14B" -> 14), the TDS explanations sheet by SECTION letter
// ("C2" -> C, "C12" -> C).
function addendumKey(item) {
  const s = String(item || '').trim();
  const digits = s.match(/^(\d+)/);
  if (digits) return digits[1];
  const letters = s.match(/^([A-Za-z]+)/);
  return letters ? letters[1].toUpperCase() : '';
}

// Do not take the model's word for it that an explanation exists.
//
// On 8 Willow Way the sheet carried SPQ entries 5, 7, 8, 11, 13 and 14 — there is NO entry 6 — yet
// the review claimed SPQ 6G was "explained on a separate addendum" and routed it to VERIFY. It
// invented the match. That is the one direction this routing must never fail in: a false CHASE is
// recoverable (the seller replies "see the addendum"), but a false PASS parks a genuinely
// unanswered disclosure question on a 17-line VERIFY list a human is skimming, and it reaches a
// buyer unanswered.
//
// So the model must first ENUMERATE the entries on the sheet (addendum_entries), and every
// explanation_on_addendum must cite one. Here we check that the cited entry actually exists and
// actually corresponds to the sub-item's number. If it does not, the flag is DOWNGRADED to
// yes_no_explanation, which chases the seller. Default to asking.
/**
 * HOW SELLERS LABEL THE SHEET. A past deal (2026-10-09) wrote "Paragraph C,
 * Line 1" and "Line 4 & 5" for TDS C1, C4, C5; the model cited "Line 1", whose
 * key came out "LINE", never "C", so a real explanation was rejected and
 * chased. Words like Paragraph / Line / Letter / Item are dropped, and on the
 * TDS a bare line number belongs to Section C (the only numbered Yes/No list).
 */
const citeClean = (x) => String(x || '').replace(/\b(paragraph|para|line|lines|letter|item|section|no\.?)\b|#/gi, ' ')
  .replace(/\s+/g, ' ').trim();
function citeKey(form, x) {
  const k = addendumKey(citeClean(x));
  return String(form || '').toUpperCase() === 'TDS' && /^\d+$/.test(k) ? 'C' : k;
}
/** The line numbers a TDS citation names: "Line 4 & 5" -> [4, 5]. */
const citeNumbers = (x) => (citeClean(x).match(/\d+/g) || []).map(Number);

/**
 * A TDS ENTRY CAN NAME ITS OWN SECTION. A past deal (2026-10-22, a Glide
 * packet): the overflow addendum numbers its entries "1) II.B. Explanation of
 * Defects" and "2) II.C.". citeKey files a bare TDS number under Section C, so
 * entry 1 became "C", the four Section B defects found no "B" entry, and the
 * explanation the review HAD found was downgraded and chased. The section a
 * TDS entry names in its own label or text ("II.B", "II B", "Section B") wins
 * over the bare-number default.
 */
const RX_TDS_SECTION = /\bII\s*\.?\s*\(?([ABC])\)?(?=[\s.:)\-]|$)|\bsection\s+(?:II\s*\.?\s*)?([ABC])\b/i;
const labelOf = (x) => citeClean(x).replace(/[^A-Za-z0-9]+/g, '').toUpperCase();
function entryKey(e) {
  const form = String(e.form || '').toUpperCase();
  if (form === 'TDS') {
    const m = `${e.item || ''} ${String(e.text || '').slice(0, 60)}`.match(RX_TDS_SECTION);
    if (m && /^\d+\)?\.?$|^\d+\)?\s*II/i.test(String(e.item || '').trim())) return (m[1] || m[2]).toUpperCase();
    if (m && !/^\d/.test(String(e.item || '').trim())) return (m[1] || m[2]).toUpperCase();
  }
  return citeKey(e.form, e.item);
}

function validateAddendumFlags(flags, entries) {
  const byForm = new Map();
  // The model cites an entry by its printed label ("1"); resolve that label to
  // the section the entry itself names.
  const byLabel = new Map();
  for (const e of entries) {
    const k = entryKey(e);
    const key = `${e.form}|${k}`;
    if (!byForm.has(key)) byForm.set(key, e);
    const label = `${String(e.form || '').toUpperCase()}|${labelOf(e.item)}`;
    if (!byLabel.has(label)) byLabel.set(label, k);
  }
  return flags.map((f) => {
    if (f.issue !== 'explanation_on_addendum') return f;
    const form = String(f.form || '').trim().toUpperCase();
    const wanted = addendumKey(f.item);
    const cited = f.addendum_item
      ? (byLabel.get(`${form}|${labelOf(f.addendum_item)}`)
        || (form === 'TDS' && (String(f.addendum_item).match(RX_TDS_SECTION) || []).slice(1).find(Boolean)
          ? String(f.addendum_item).match(RX_TDS_SECTION).slice(1).find(Boolean).toUpperCase() : '')
        || citeKey(form, f.addendum_item))
      : '';
    const entry = byForm.get(`${form}|${wanted}`);
    // On the TDS, a citation by line number must name THIS line: "Line 4 & 5"
    // explains C4 and C5, not C9.
    const itemNo = Number((String(f.item || '').match(/\d+/) || [])[0]);
    const nums = citeNumbers(f.addendum_item);
    const lineOk = form !== 'TDS' || !nums.length || !itemNo || nums.includes(itemNo);
    // Valid only when the sheet really has an entry under this sub-item's number, and the entry
    // the model cited is that same one (it may not borrow entry 5 to explain 6G).
    const ok = !!entry && !!wanted && (!cited || cited === wanted) && lineOk;
    if (ok) return f;
    const ref = [f.form, f.item].filter(Boolean).join(' ');
    // NO ENTRIES VISIBLE AT ALL is a different situation from a claim that does not
    // match one. The downgrade below exists to stop the model stretching entry 5 to
    // cover 6G, which is only possible when it can SEE the sheet. When the reviewed
    // pages contain no addendum entries whatsoever, the sheet was never rendered —
    // the answer review gets the ~14 seller-answer pages of a 66-page packet and the
    // explanation sheets live among the other 52. The model is blind here, not
    // overreaching, so downgrading to yes_no_explanation turns "I could not see it"
    // into "the seller never wrote it" and chases them for signed work. That is the
    // A past deal failure: nine items downgraded with "entries seen: none".
    // Route to VERIFY, where a human can open the whole package.
    if (!entries.length) {
      console.warn(`[disclosure-intake] ${ref}: cites an explanation on a separate sheet, but NO `
        + 'addendum entries were visible in the reviewed pages, so the sheet was never rendered '
        + '— routed to VERIFY, NOT chased.');
      return { ...f, issue: 'cited_attachment_unseen' };
    }
    console.warn(`[disclosure-intake] ${ref}: claimed an addendum explanation`
      + `${cited ? ` (cited entry "${f.addendum_item}")` : ' (cited no entry)'}`
      + `, but the sheet has no entry "${wanted}" for ${form || 'that form'}`
      + ` [entries seen: ${entries.map((e) => `${e.form} ${e.item}`).join(', ') || 'none'}]`
      + ' — DOWNGRADED to yes_no_explanation, so the seller is asked for it.');
    return {
      ...f,
      issue: 'yes_no_explanation',
      document: '',
      addendum_item: '',
      reason: `marked Yes but no explanation is provided, on the form or on the separate explanations sheet`,
    };
  });
}

// ----------------------------------------------------------------------------
// MERGING THE fhds KEY ANSWER ACROSS BATCHES.
//
// fhds is a COMPLETENESS reading ("an FHDS is present AND complete"), not a
// seller answer, so the "first non-na answer wins" rule the other key answers use
// is wrong the moment one delivery carries MORE THAN ONE copy of the form. A
// vendor NHD / Wildfire report bundles a BLANK FHDS as an attachment: when its
// batch runs first it answers "no" and the signed copy's "yes" is thrown away.
// That is how a past deal logged fhds=no with a fully completed, signed
// FHDS sitting in the package.
//
// Complete-somewhere-in-the-package is the truth, so a "yes" from ANY batch wins.
// Same principle as applyAvidRule: any AVID satisfies the requirement.
//
// Deliberately NOT applied to spq_7e / hoa_any_no / fire_clearance. Those are
// seller ANSWERS rather than completeness, and letting a "yes" win there could
// mask a real "No", which is the expensive direction to be wrong in.
//
// Shared by BOTH merge sites (the per-delivery batch loop and the
// accumulate/finalize path) because this file's history is one copy of a rule
// quietly drifting from the other.
// ----------------------------------------------------------------------------
function mergeFhdsAnswer(current, incoming) {
  if (incoming === 'yes') return 'yes';
  if (current === 'na' && incoming && incoming !== 'na') return incoming;
  return current;
}

// First non-"na" value wins per field (the SPQ/TDS usually land in one batch) —
// EXCEPT fhds, which is a completeness reading rather than a seller answer and so
// takes a "yes" from any batch. See mergeFhdsAnswer for why.
function mergeKeyAnswers(acc, next) {
  if (!next) return acc;
  if (acc.spq_7e === 'na' && next.spq_7e && next.spq_7e !== 'na') acc.spq_7e = next.spq_7e;
  if (acc.hoa_any_no === 'na' && next.hoa_any_no && next.hoa_any_no !== 'na') acc.hoa_any_no = next.hoa_any_no;
  if (acc.fire_clearance === 'na' && next.fire_clearance && next.fire_clearance !== 'na') {
    acc.fire_clearance = next.fire_clearance;
    if (next.fire_clearance_item) acc.fire_clearance_item = next.fire_clearance_item;
  }
  acc.fhds = mergeFhdsAnswer(acc.fhds, next.fhds);
  if ((!acc.tds_section_iii || acc.tds_section_iii === 'na') && next.tds_section_iii && next.tds_section_iii !== 'na') acc.tds_section_iii = next.tds_section_iii;
  mergeSpqPrinting(acc, next);
  // The FHDS boxes from every read, combined so a box counts only when the reads agree (lib/fhds-rules combineFhdsReads).
  if (next.fhds_boxes) {
    acc.fhds_reads = [...(acc.fhds_reads || []), next.fhds_boxes];
    acc.fhds_boxes = require('./lib/fhds-rules').combineFhdsReads(acc.fhds_reads);
  }
  return acc;
}

// Answer review over crisp Q&A page images. Renders each doc's Q&A pages (Path A text selection,
// Path B windowed image classify), batches the images under the request cap, and runs
// ANSWER_REVIEW_PROMPT on them. When a delivery has no seller Q&A pages this correctly returns zero
// flags — it does NOT dump whole PDFs at the model (the document-block fallback that produced the
// 1.1M-token 400 is gone). A genuine render failure is reported loud, never silently skipped.
async function reviewAnswers(docs) {
  let qaImages = [];
  const selections = [];
  let anyFailed = false;
  for (const d of docs) {
    try {
      const buf = Buffer.from(d.base64 || '', 'base64');
      const { images, selection, status } = await renderQAPageImages(buf, d.name, {
        texts: d._texts,
        skipBookletStatement: d._skipBookletStatement === true,
        skipPages: d._skipPages || [],
        mustPages: d._mustPages || [],
      });
      qaImages = qaImages.concat(images);
      if (selection) selections.push(selection);
      if (status === 'failed') anyFailed = true;
    } catch (err) {
      anyFailed = true;
      console.warn(`[disclosure-intake] Q&A render/classify failed for "${d.name}": ${err.message}`);
      selections.push(`${d.name}: RENDER FAILED (${err.message.slice(0, 40)}) — not audited`);
    }
  }
  console.log(`[disclosure-intake] page selection: ${selections.join(' | ') || '(none)'}`);
  // Which pages of which document were actually put in front of the model, for
  // the job pipeline's page accounting. Derived from the rendered image names.
  const reviewedPages = {};
  for (const img of qaImages) {
    const m = String(img.name || '').match(/^(.*) qa-p(\d+)$/);
    if (m) (reviewedPages[m[1]] = reviewedPages[m[1]] || []).push(Number(m[2]));
  }
  if (!qaImages.length) {
    // No Q&A images. For a delivery with no seller-answered pages (an RPA packet, an NHD-only
    // report) this is the correct, cheap answer: zero flags. The old code instead shipped every
    // whole PDF as document blocks — the path that 400'd on a 455-page packet and, because the
    // throw unwound through Promise.all, discarded the entire delivery's identified forms. We never
    // dump a whole packet again. A real render failure is surfaced loud so a miss shows in the log.
    if (anyFailed) {
      console.warn('[disclosure-intake] answer review INCOMPLETE: a document could not be rendered for audit (see page selection above)');
    } else {
      console.log('[disclosure-intake] no seller Q&A pages in this delivery — answer review is a no-op (0 flags)');
    }
    return { responseFlags: [], keyAnswers: { ...EMPTY_KEY_ANSWERS }, dropped: [], incomplete: anyFailed, selections, reviewedPages };
  }

  // Batch the images under the request size/count cap, SCANNED PAGES APART from
  // digital ones, so every flag can be traced to whether it was read off a scan
  // (flags carry a form and an item, never a page). See SCAN_PAGE_TEXT_MIN.
  const batches = packReviewBatches(qaImages);

  /**
   * A SCANNED FORM IS REVIEWED WITH THE TYPED EXPLANATIONS THAT ANSWER IT.
   * A past deal (2026-10-09): a wet-signed TDS/SPQ scan in one file, and the
   * seller's typed "Attachment to Sellers' Written Disclosures" (every Yes
   * explained, by paragraph and letter) in another. Scanned pages are batched
   * apart from digital ones, so the scan was read without the sheet and 26 Yes
   * answers came back "no explanation". The digital batches run first; the
   * typed sheet's text and the entries they listed now ride along with every
   * scanned batch, and validate its addendum claims.
   */
  // Whole DOCUMENT, not page by page: the sheet's last page is narrative with no
  // "Paragraph"/"Letter" markers (one deal's page 5), and a TA or AAA mentions
  // "addendum" without being one. A document is a sheet when a page of it says so.
  const RX_EXPL_SHEET = /attachment\s+to\s+sellers?['\u2019]?|seller['\u2019]?s?\s+explanations?|explanations?\s+(sheet|addendum|to)|questionnaire\s+explanations|written\s+disclosures\s+dated/i;
  const docOf = (img) => String(img.name || '').replace(/\s+qa-p\d+$/, '');
  // Files that are addenda and nothing else: their text also goes to any DIGITAL request their pages did not fit in (2026-12-11).
  const addendumDocs = [...new Set(qaImages.map(docOf))].filter((doc) => isAddendumFile(
    qaImages.filter((img) => !img.scanned && docOf(img) === doc).map((img) => img.text)));
  const sheetDocs = new Set([...addendumDocs, ...qaImages.filter((img) => !img.scanned && RX_EXPL_SHEET.test(img.text || '')).map(docOf)]);
  const sheetText = qaImages
    .filter((img) => !img.scanned && sheetDocs.has(docOf(img)) && String(img.text || '').trim())
    .map((img) => `[${img.name}]\n${String(img.text).trim()}`)
    .join('\n\n')
    .slice(0, 30000);
  if (sheetText && batches.some((b) => b.every((img) => img.scanned))) {
    console.log(`[disclosure-intake] scanned pages will be reviewed with the typed explanations in: ${[...sheetDocs].join(', ')}`);
  }
  const carriedEntries = [];

  let responseFlags = [];
  const keyAnswers = { ...EMPTY_KEY_ANSWERS };
  for (let i = 0; i < batches.length; i++) {
    // labels is for the usage-sheet Note only — it is NOT sent to the model, so this
    // stays a pure logging change and the review behaviour is untouched.
    const labels = batches[i].map((img) => img.name || 'page');
    const content = batches[i].map((img) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: img.base64 },
    }));
    const isScanBatch = batches[i].every((img) => img.scanned);
    if (!isScanBatch) {
      const here = new Set(batches[i].map((img) => img.name));
      const unseen = qaImages.filter((img) => !img.scanned && !here.has(img.name) && addendumDocs.includes(docOf(img)) && String(img.text || '').trim());
      if (unseen.length) {
        content.push({
          type: 'text',
          text: 'ADDENDUM IN THIS SAME PACKAGE (typed, not among the images above). It IS in the package: read it exactly as rules '
            + '(b2) and (b2a) describe before raising yes_no_explanation, and list its entries in "addendum_entries".\n\n'
            + unseen.map((img) => `[${img.name}]\n${String(img.text).trim()}`).join('\n\n').slice(0, 30000),
        });
      }
    }
    if (isScanBatch && (sheetText || carriedEntries.length)) {
      content.push({
        type: 'text',
        text: 'SEPARATE EXPLANATIONS SHEET IN THIS SAME PACKAGE (typed, not among the images above). Treat it '
          + 'exactly as rule (b2) describes: a Yes sub-item explained here is explanation_on_addendum, never '
          + 'yes_no_explanation, and list its entries in "addendum_entries".\n\n'
          + (sheetText ? `${sheetText}\n\n` : '')
          + (carriedEntries.length
            ? `Entries already read off that sheet: ${carriedEntries.map((e) => `${e.form} ${e.item}: ${e.text}`).join(' | ').slice(0, 8000)}`
            : ''),
      });
    }
    content.push({ type: 'text', text: reviewPrompt() });
    // Record WHICH pages were reviewed, not just how many. classifyQAPages is a model
    // call and is NOT deterministic (same 46-page file, three runs, two different page
    // sets), so "11 page(s)" alone can't tell you afterwards whether the page carrying a
    // given form was ever actually looked at.
    // The selection record rides along on batch 1 so the ledger row shows not just which pages
    // WERE reviewed but which were skipped — a miss is then visible in the Sheet, not silent.
    const selectionNote = i === 0 && selections.length ? ` || selection: ${selections.join(' ; ')}` : '';
    const note = `answer-review-images | batch ${i + 1}/${batches.length} | ${batches[i].length} page(s): ${labels.join(', ')}${selectionNote}`;
    const settled = await Promise.allSettled(
      Array.from({ length: reviewPasses() }, (_, k) => callClaude(
        content, 48000, `${note}${reviewPasses() > 1 ? ` | pass ${k + 1}/${reviewPasses()}` : ''}`)));

    const passes = [];
    for (let k = 0; k < settled.length; k++) {
      if (settled[k].status === 'fulfilled') { passes.push(parseAnswerReview(settled[k].value, isScanBatch ? carriedEntries : [])); continue; }
      console.warn(`[disclosure-intake] answer-review batch ${i + 1}/${batches.length} pass ${k + 1}/`
        + `${reviewPasses()} FAILED (${settled[k].reason && settled[k].reason.message}); `
        + 'continuing on the other pass(es)');
    }
    // Every pass failing is the pre-existing single-pass failure, so behave as before
    // and let the caller's per-batch isolation handle it.
    if (!passes.length) throw (settled[0] && settled[0].reason) || new Error('answer review returned nothing');

    const merged = unionReviewFlags(passes.map((x) => x.responseFlags));
    // HOW MANY PASSES RAISED EACH FLAG. Recorded, not acted on (2026-10-02): the
    // idea is that a scan finding both passes agree on is a clear mark, and one
    // only one pass saw is an ambiguous one. Megan wants evidence first, so this
    // only shows up in the log and the VERIFY note until it is judged.
    if (passes.length > 1) {
      const keyOf = reviewFlagKey;   // the same item-code key the union uses, so a renamed question still counts both reads
      for (const f of merged) {
        if (!f) continue;
        f.pass_count = passes.filter((x) => (x.responseFlags || []).some((g) => keyOf(g) === keyOf(f))).length;
        f.pass_total = passes.length;
      }
    }
    if (isScanBatch) {
      for (const f of merged) if (f) f.from_scan = true;
      if (passes.length > 1 && merged.length) {
        console.log(`[disclosure-intake] scanned batch ${i + 1}: pass agreement `
          + merged.map((f) => `${[f.form, f.item].filter(Boolean).join(' ')}=${f.pass_count}/${f.pass_total}`).join(', '));
      }
    }
    if (merged.length) responseFlags = responseFlags.concat(merged);
    for (const x of passes) mergeKeyAnswers(keyAnswers, x.keyAnswers);
    if (!isScanBatch) for (const x of passes) carriedEntries.push(...(x.addendumEntries || []));
    // Log per-pass counts AND what the union recovered. This is the telemetry that
    // says whether the second pass is worth its money: "+N only pass 2 saw" is a
    // finding one pass would have dropped on the floor.
    const counts = passes.map((x) => x.responseFlags.length);
    const best = Math.max(0, ...counts);
    console.log(`[disclosure-intake] answer-review image batch ${i + 1}/${batches.length} `
      + `(${batches[i].length} page[s]): ${merged.length} flag(s)`
      + (passes.length > 1
        ? ` [${passes.length} passes: ${counts.join(' / ')} -> ${merged.length} unioned`
          + `${merged.length > best ? `, +${merged.length - best} no single pass caught` : ''}]`
        : ''));
  }
  return { responseFlags, keyAnswers, dropped: [], incomplete: false, selections, reviewedPages };
}

// ----------------------------------------------------------------------------
// TWO REVIEW PASSES, UNIONED — because ONE pass silently drops real findings.
//
// Measured on a past deal, four runs over a byte-identical packet: the
// answer review returned 1, 8, 9 and 8 flags. The genuine TDS finding (operating
// condition marked No while "built-in BBQ" is written on the explanation line)
// appeared in only TWO of the four. A real defect on a document the buyer signs
// was invisible half the time.
//
// The usual fix, temperature 0, IS NOT AVAILABLE HERE. These calls run
// `thinking: { type: 'adaptive' }`, and the API rejects temperature changes when
// extended thinking is on, so sampling is pinned at the default 1.0. Turning
// thinking off to buy determinism would strip careful reasoning from the one pass
// that needs it most.
//
// So: ask twice and keep anything either pass found. That does not make the
// review deterministic, it makes a MISS have to happen twice. Union, never
// intersect — the failure mode here is omission, not invention.
//
// This is only safe now. Before the 2026-09-15 fixes a union would have doubled
// the noise, because the volatile flag classes were the unprovable ones
// (attachment-citation claims, vendor-bundle section flags). Those are now
// filtered to VERIFY deterministically, so extra recall costs VERIFY lines rather
// than false chases to an agent.
//
// The two passes run CONCURRENTLY, so wall clock is the slower of the two rather
// than the sum — this function already runs ~280s against a 15-minute ceiling.
// allSettled, not all: one pass failing must degrade to single-pass behaviour,
// never discard a batch that did come back.
//
// Dedup on form|item|issue. When both passes report an item the SAME way it
// appears once; when they characterise it differently both survive, because
// choosing between them would be us deciding which pass was right. The
// redundancy lands mostly in VERIFY, where a human is reading anyway.
//
// COST LEVER: ANSWER_REVIEW_PASSES, clamped 1-3. Set it to 1 to go back to one
// pass without a deploy.
// ----------------------------------------------------------------------------
const ANSWER_REVIEW_PASSES_ENV = Math.max(1, Math.min(3,
  parseInt(process.env.ANSWER_REVIEW_PASSES || '2', 10) || 2));
// A trial may ask for a different number of reads (email-triage-test-background passes=3, 2026-12-03); real runs use the setting.
let REVIEW_PASSES_OVERRIDE = 0;
function setReviewPasses(n) { REVIEW_PASSES_OVERRIDE = Math.max(0, Math.min(3, Number(n) || 0)); }
const reviewPasses = () => REVIEW_PASSES_OVERRIDE || ANSWER_REVIEW_PASSES_ENV;
/*
  THE READS AGREE when MOST of them raised it: 2 of 2, 2 of 3, 3 of 3 (2026-12-03,
  for a third read). With two reads that is both, exactly as before.
*/
const readsAgree = (f) => Number(f && f.pass_total) >= 2 && Number(f.pass_count) * 2 > Number(f.pass_total);

/*
  ONE QUESTION, ONE KEY, BY THE FORM'S OWN ITEM CODE (Megan, 2026-12-03: "Match
  names by the form's real item code, not a list of names from past deals").
  The two review reads name the same question differently ("Section 2" / "2",
  "II A, 220 Volt Wiring" / "II A 220 Volt Wiring"), which split their
  agreement in half and sent a both-reads catch on a scanned page to the glance
  list. The key is the item as printed: a leading "Section", "Paragraph",
  "Item", "Question" or "Line" word and the form's own code repeated in front
  are dropped, and case, spaces and punctuation (other than the parentheses of
  "2C(4)") do not count. Different words stay different: "seller signature" and
  "V" are two keys.
*/
const { itemCode } = require('./lib/item-code');
const reviewFlagKey = (f) => [
  String((f && f.form) || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''),
  itemCode(f && f.form, f && f.item),
  String((f && f.issue) || '').trim().toLowerCase(),
].join('|');

function unionReviewFlags(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const f of list || []) {
      const k = reviewFlagKey(f);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(f);
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// FLAG ORDER. Megan's rule, 2026-09-15: TDS first, then SPQ, then the rest.
//
// The flag list was rendered in arrival order — model output order, batch by
// batch — so the same packet listed FHDS, then SPQ, then TDS one run and a
// different order the next. An agent reading the email cannot scan an arbitrary
// order against the forms on their desk, and a list that reshuffles every run
// reads as machine noise rather than a considered request.
//
// Forms not named in FORM_ORDER fall in alphabetically after the named ones, so
// a new form needs no code change. Flags with no form at all (the compliance-list
// readings carry form:'') sort last: they are not about one document.
//
// Within a form, items sort NATURALLY, so 7A comes before 12A before 15E. Plain
// string order puts "12A" ahead of "7A", which is exactly the small wrongness
// that makes a careful list look generated.
// ----------------------------------------------------------------------------
const FORM_ORDER = ['TDS', 'SPQ'];

// [bucket, tiebreak] — 0 = explicitly ordered, 1 = other named form, 2 = no form.
function formRank(form) {
  const f = String(form == null ? '' : form).trim().toUpperCase();
  if (!f) return [2, ''];
  const i = FORM_ORDER.indexOf(f);
  return i >= 0 ? [0, String(i).padStart(3, '0')] : [1, f];
}

// "7A" -> ["7","a"], so digit runs can be compared as numbers rather than text.
function naturalChunks(v) {
  return String(v == null ? '' : v).toLowerCase().match(/\d+|\D+/g) || [];
}

function compareNatural(a, b) {
  const x = naturalChunks(a);
  const y = naturalChunks(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i];
    const q = y[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pIsNum = /^\d/.test(p);
    const qIsNum = /^\d/.test(q);
    if (pIsNum && qIsNum) {
      const d = parseInt(p, 10) - parseInt(q, 10);
      if (d) return d;
      continue;
    }
    // A numbered sub-item sorts ahead of a named one: TDS 1 before TDS "Section III".
    if (pIsNum !== qIsNum) return pIsNum ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

// Array.sort is stable in Node, so two flags on the same form AND item keep the
// order the review reported them in.
/**
 * A SELLER FORM WITH NO SELLER SIGNATURE (2026-10-02).
 *
 * The earthquake statement arrived with every box answered and the seller's
 * line holding only a typed "Carol Ann Walsh, Trustee": no signature, no date.
 * Nothing in the intake looked at signatures. This is the FREE version Megan
 * chose: identify already reads the date beside the seller's signature on
 * every form ("signed"), so a seller-signed form with none is the evidence.
 *
 * What it cannot do, by construction: see initials, see the listing agent's
 * line, or tell "not signed" from "signed but the date was unreadable". That
 * last one is why it goes to VERIFY, which a person reads, rather than the
 * chase email, unless SELLER_SIGNATURE_CHASE=true. The full per-line audit
 * (lib/document-audit.js, seller + listing agent, footer initials) is the
 * planned upgrade before Keeva launches.
 *
 * Only forms that ALWAYS carry a seller signature line, so a form with no seller
 * line can never be accused. Judged per FORM FAMILY across the delivery: any
 * signed copy clears it, so a blank template bundled in a vendor report or the
 * earthquake guide booklet cannot raise it on its own.
 */
// NOT the AVID: it is the agent's form, and its own text says the seller's
// initials "are not required but can be used as evidence" of receipt. 10323
// A past deal (2026-10-09) listed it as unsigned with the initials right there.
const SELLER_SIGNED_CODES = new Set(['TDS', 'SPQ', 'ESD', 'FHDS', 'LPD', 'WCMD', 'WHSD', 'SBSA', 'SFLS', 'MCA', 'NHD']);
const SELLER_SIGNED_NAMES = [/earthquake\s+risk\s+disclosure\s+statement/i];
const sellerSignatureChase = () => String(process.env.SELLER_SIGNATURE_CHASE || '').toLowerCase() === 'true';

/** "Residential Earthquake Risk Disclosure Statement (..., 2020 Edition)" -> one family. */
function formFamily(f) {
  const code = String((f && f.code) || '').trim().toUpperCase().replace(/[\s-]+(LA|BA)$/, '');
  // ONE EARTHQUAKE STATEMENT, MANY NAMES. A past deal (2026-10-09) listed the
  // same unsigned statement three times: by its full name, as "ERD" and as
  // "HGES" (the guide it ships inside).
  if (/^(ERD|HGES|RERDS|HGES-?ERD)$/.test(code) || /earthquake\s+risk\s+disclosure\s+statement/i.test(String((f && f.name) || ''))) {
    return 'EQ-STATEMENT';
  }
  if (code) return code;
  return String((f && f.name) || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}

function requiresSellerSignature(f) {
  const code = String((f && f.code) || '').trim().toUpperCase().replace(/[\s-]+(LA|BA)$/, '');
  if (code && SELLER_SIGNED_CODES.has(code)) return true;
  const name = String((f && f.name) || '');
  // "NHD Receipt" / booklet receipts are not the statement.
  if (/receipt|booklet|pamphlet/i.test(name)) return false;
  return SELLER_SIGNED_NAMES.some((re) => re.test(name));
}

/** The seller-signed forms in this delivery with no seller signature date on any copy. */
function unsignedSellerForms(forms) {
  const families = new Map();
  for (const f of forms || []) {
    if (!f || !requiresSellerSignature(f)) continue;
    const key = formFamily(f);
    if (!key) continue;
    const g = families.get(key) || { form: f, signed: false };
    if (String(f.signed || '').trim()) g.signed = true;
    families.set(key, g);
  }
  return [...families.values()].filter((g) => !g.signed).map((g) => g.form);
}

/**
 * "ESD" ON AN EARTHQUAKE QUESTION IS THE WRONG FORM. On 100 Example Ave the
 * review labelled the Residential Earthquake Risk Disclosure Statement's items
 * "ESD 1" ... "ESD 7" (Earthquake Safety Disclosure, presumably), which is the
 * code of the Exempt Seller Disclosure - a different form with none of these
 * questions. A flag labelled ESD whose item or reason is about one of the
 * statement's features is relabelled, so a real chase names the right form.
 */
const EQ_STATEMENT_NAME = 'Earthquake Risk Disclosure Statement';
const RX_EQ_STATEMENT_TOPIC = /water\s*heater|bolted|cripple|crawl\s*space|unreinforced\s+masonry|hillside|tall\s+(foundation\s+walls|posts)|piers?\s+and\s+posts|room\s+over\s+(the\s+)?garage/i;
function relabelEarthquakeFlags(list) {
  let n = 0;
  for (const f of list || []) {
    if (!f || !/^\s*esd\s*$/i.test(String(f.form || ''))) continue;
    if (!RX_EQ_STATEMENT_TOPIC.test(`${f.item || ''} ${f.reason || ''}`)) continue;
    f.form = EQ_STATEMENT_NAME;
    n++;
  }
  if (n) console.log(`[disclosure-intake] ${n} flag(s) labelled ESD were earthquake-statement items, relabelled "${EQ_STATEMENT_NAME}"`);
  return list;
}

/**
 * Two kinds of flag the review cannot stand behind, retagged in place for VERIFY.
 * See the comments at the call site in reconcileAndCallback.
 */
function routeUnconfirmedFlags(allFlags, opts = {}) {
  const fhdsDefault = [];
  // Read off a SCAN: anything that depends on which box a pen mark sits in, or
  // on whether a page was seen at all. A blank written field (detail_incomplete,
  // "the location is left blank") is legible on a scan and is kept.
  const scanUnconfirmed = [];
  // Questions another read found explained on a DIFFERENT form (see explainedElsewhere below).
  const keyOfFlag = (f) => `${String(f.form || '').trim().toUpperCase()}|${String(f.item || '').trim().toUpperCase()}`;
  const misplaced = new Set(allFlags.filter((f) => f && f.issue === 'explanation_misplaced').map(keyOfFlag));
  for (const f of allFlags) {
    if (!f || f.issue === 'cited_attachment_unseen' || f.issue === 'explanation_on_addendum'
      || f.issue === 'explanation_possible_match' || f.issue === 'addendum_possible_match_dup' || f.issue === 'duplicate_form_copy') continue;
    /*
      ONE READ SAID "NO EXPLANATION", THE OTHER DID NOT, AND THE PACKAGE HAS AN
      OVERFLOW ADDENDUM (Edelyn, 2026-12-02: TDS II A asked
      for, "Explanation in TOA"). A typed page too: the disagreement itself is
      the doubt. To VERIFY, not to the listing agent.
    */
    if (opts.hasAddendum && f.issue === 'yes_no_explanation' && Number(f.pass_total) >= 2 && !readsAgree(f)) {
      f.original_issue = f.issue;
      f.issue = 'scan_unconfirmed';
      scanUnconfirmed.push(f);
      continue;
    }
    const text = `${f.item || ''} ${f.reason || ''}`;
    // About 3B or 3C, saying nothing is chosen, and NOT claiming 3A is blank: an
    // unmarked 3A (IS / IS NOT) is a real defect and keeps its chase.
    const about3BC = /\b3\s*\(?[bc]\b/i.test(text);
    const nothingChosen = /\b(no|not|none|nothing)\b[^.;]{0,50}\b(select|check|mark|chos|complet)/i.test(text);
    const blank3A = /\b3\s*\(?a\b[^.;]{0,40}\b(not|no|un)\w*\s*(marked|checked|selected|answered|completed)/i.test(text)
      || /\b3\s*\(?a\b[^.;]{0,20}\b(blank|empty)/i.test(text);
    // Rule 8, narrowed (Megan, 2026-12-02): when 3A says the property IS subject to a local ordinance and no 3C
    // option is chosen, that is a real finding, never the 3B(1)/3C(1) default.
    const isSubject3A = /\b3\s*\(?a\b[^.;]{0,80}\bis\s+subject\b|\bproperty\s+is\s+subject\b|\bIS subject\b/i.test(text) && !/\bis\s+not\s+subject\b/i.test(text);
    if (/fhds/i.test(String(f.form || '')) && about3BC && nothingChosen && !blank3A && !isSubject3A) {
      f.original_issue = f.issue;
      f.issue = 'fhds_default_option';
      fhdsDefault.push(f);
      continue;
    }
    // A BLANK WRITTEN FIELD is as legible on a scan as on a digital page: 1747
    // A past deal's TDS "AS OF (DATE)" really was empty and was held back for nothing.
    // Kept in the chase when the claim is about a blank and says nothing about
    // which box a mark is in.
    const blankWrittenField = /\b(left\s+)?blank\b|\bempty\b|not\s+filled|no\s+date\b/i.test(text)
      && !/\bcheck(ed|box)?\b|\bmark(ed|s)?\b|\bbox(es)?\b|\byes\b|\bno\b(?!\s+date)|\bselect(ed)?\b/i.test(text);
    /**
     * A QUESTION WITH NO MARK AT ALL is legible on a scan too. A past deal
     * (2026-10-09): SPQ 6A, 6B and 6K were genuinely unanswered, both review
     * passes said so, and all three went to VERIFY, which Megan does not read,
     * so they vanished. The a past deal errors that started this rule were about
     * WHICH box a mark sat in; "no mark in either box" has no box to misplace.
     * Chased when every pass agreed; a one-pass reading still goes to VERIFY.
     */
    const agreedBlank = f.issue === 'unanswered' && readsAgree(f);
    // TDS SECTION III WITH NO BOX CHECKED goes to the agent, not the check
    // list (Megan, 2026-10-09: "I do want the section III item about the AVID
    // to have a checkbox at the very least"). Still only when every pass agreed:
    // on a past deal a one-off reading called a completed Section III blank.
    const agreedSectionIII = isTdsSectionIII(f) && readsAgree(f);
    // A YES WITH NO EXPLANATION ANYWHERE, every pass agreeing. A past deal
    // TDS C9 (major damage, marked Yes; the seller's sheet explains Lines 1,
    // 4 & 5 and 11 only) sat in the check list; a past deal SPQ 6G was the same
    // and Megan sent it. Reliable now that scanned pages are read WITH the
    // typed sheet: what is left is a Yes nothing explains.
    const agreedUnexplained = f.issue === 'yes_no_explanation' && readsAgree(f);
    /*
    EXPLAINED ON THE OTHER FORM ONLY (Megan, 2026-11-24, her
      option #2): SPQ 15D marked Yes with its own line blank, the shared wall
      and fence explained only on TDS C2. One read said "no explanation", the
      other "explanation misplaced", so it went to VERIFY and the agent was
      never asked. Each form must stand on its own: a Yes whose explanation
      sits only on the other form is asked for, scan or not.
    */
    const explainedElsewhere = f.issue === 'yes_no_explanation'
      && (misplaced.has(keyOfFlag(f)) || /\b(only|related)\b[^.;]{0,40}\b(note|explanation)\b[^.;]{0,30}\bon\s+(the\s+)?(TDS|SPQ)\b/i.test(String(f.reason || '')));
    if (f.from_scan && f.issue !== 'detail_incomplete' && !blankWrittenField && !agreedBlank && !agreedSectionIII
      && !agreedUnexplained && !explainedElsewhere) {
      f.original_issue = f.issue;
      f.issue = 'scan_unconfirmed';
      scanUnconfirmed.push(f);
    }
  }
  return { fhdsDefault, scanUnconfirmed };
}

/**
 * THE CHASE LINES, IN MEGAN'S VOICE (2026-10-02).
 *
 * A listing agent on a past deal replied "Is she putting this through AI or
 * something?" to a list of seven lines that each read "Marked No; however, the
 * property is in a homeowners association (Hollywoodland Homeowners
 * Association). The response should be revised to Yes." Two things gave it
 * away: the same robotic sentence on every line, and ONE fact repeated seven
 * times. So each line now reads like a coordinator wrote it, and lines that rest
 * on the same reason are folded into one (groupReviseLines).
 */
const dashless = (v) => String(v || '').replace(/\s*[—–]\s*/g, ', ').trim();
/** The model's reason without its own trailing "please ..." (the line adds the ask). */
const reasonOf = (f) => dashless(f && f.reason).replace(/[;.,]\s*please\b[\s\S]*$/i, '').replace(/[.;,\s]+$/, '');
const refOf = (f) => [f && f.form, f && f.item].filter(Boolean).join(' ');
const verbFor = (src) => (/(documents|instructions)\b/i.test(src) ? 'indicate' : 'indicates');

const isTdsSectionIII = (f) => !!f && /^tds$/i.test(String(f.form || '').trim())
  && /section\s*(iii|3)\b|^iii$/i.test(String(f.item || '').trim());

function reviseLineFor(f) {
  // THE TDS's "ADDITIONAL DWELLING UNITS" BOX, in plain words. A past deal
  // (2026-10-12): "TDS additional dwelling units is marked blank, which does
  // not match SPQ" left Megan asking what it meant. It is the unlabeled first
  // box on TDS page 1 ("This property is a duplex, triplex, fourplex, or
  // otherwise has additional dwelling units ... This TDS is for ALL units (or
  // only unit(s)...)"), unchecked while the SPQ discloses an ADU.
  if (/^tds$/i.test(String(f.form || '').trim()) && /additional\s+dwelling|duplex|multi-?unit|\badu\b|units?\s+box/i.test(`${f.item || ''}`)) {
    const src = dashless(f.other_form || f.source || f.reason || '');
    const where = /spq\s*\d+[a-z]?/i.exec(src);
    return `TDS page 1, first line: the box for "duplex, triplex, fourplex, or otherwise has additional dwelling units" `
      + `is not checked, but ${where ? `${where[0].toUpperCase()} discloses` : 'the SPQ discloses'} an additional dwelling unit (ADU). `
      + 'Could the seller check that box and mark whether the TDS covers all units or only certain ones?';
  }
  // The listing agent's own part of the TDS, asked in plain words.
  if (isTdsSectionIII(f)) {
    const unsigned = /\bsign|signature|unsigned/i.test(String(f.reason || ''));
    return 'TDS Section III (Agent\'s Inspection Disclosure): none of the boxes are checked. Could the listing agent '
      + `check one (usually "See attached AVID")${unsigned ? ', and sign and date it' : ''}?`;
  }
  const ref = refOf(f);
  const why = reasonOf(f);
  const marked = f.marked || 'No';
  /**
   * SAY THE ITEM ONCE. A past deal (2026-10-22): every line read
   * "SPQ 6G: 6G is marked Yes ...", "SPQ 10B: 10B (mold ...) is marked Yes".
   * Megan: "these all say the section twice". When the reason itself opens
   * with the item, it is joined to the reference instead of repeated:
   * "SPQ 6G is marked Yes ...", "SPQ 10B (mold ...) is marked Yes ...".
   */
  const item = String(f.item || '').trim();
  const lead = item && why ? why.match(new RegExp(`^(?:${String(f.form || '').trim()}\\s+)?${item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])\\s*`, 'i')) : null;
  const joined = lead ? `${ref} ${why.slice(lead[0].length)}` : '';
  const line = (fallback, ask) => (joined ? `${joined}. ${ask}` : `${ref}: ${fallback}. ${ask}`);
  if (f.issue === 'detail_incomplete') return `${ref}: ${why}. Could you fill that in, or mark it Unknown?`;
  if (f.issue === 'verify_mismatch') return `${ref}: ${why}${/[?!]$/.test(why) ? '' : '.'}`;
  if (f.issue === 'entity_signer') return dashless(f.reason);
  if (f.issue === 'seller_signature_missing') {
    return `${f.form || 'This form'}: the seller's signature and date look to be missing. Could the seller sign and date it, or could you send the signed copy?`;
  }
  if (f.issue === 'yes_no_explanation') return line(why || 'marked Yes with no explanation', 'Could the seller add a short explanation?');
  if (f.issue === 'unanswered') return line(why || 'this one was left blank', 'Could the seller answer it?');
  if (f.issue === 'explanation_unclear') return line(why || 'the explanation is a little unclear', 'Could the seller clarify?');
  /**
   * THE SELLER DID EXPLAIN IT, ON THE WRONG LINE. A past deal (2026-10-09):
   * the 7A alterations sat on the item 8 line, and 15E's explanation was
   * labeled D. Asking for "a short explanation" of something already explained
   * reads as a machine; saying where it is and suggesting the fix does not.
   * Megan: "address its on the wrong line and suggest updating".
   */
  if (f.issue === 'explanation_misplaced') {
    const where = dashless(f.found_on);
    const place = !where ? 'written on a different line'
      : /^label/i.test(where) ? where
      : /^(on|under|in)\b/i.test(where) ? `written ${where}` : `written on ${where}`;
    return `${ref}: the explanation is there, but it is ${place}. `
      + `Could the seller update it so it sits with ${f.item ? f.item : 'the right item'}?`;
  }
  const t = f.discrepancy_type || (f.other_form ? 'inconsistent' : f.document ? 'document' : f.source ? 'transaction' : 'incorrect');
  /**
   * "UPDATE IT TO YES" ONLY WHEN THAT IS THE FIX. A past deal (2026-10-23):
   * "SOLAR 1C is marked Yes ... Could you update it to Yes?", "SOLAR 3B(1) is
   * marked 5/2018 ... update it to Yes?", and "SPQ 7F is marked No, but 7F is
   * marked No, yet ...". The ask defaulted to Yes whenever the review named no
   * fix, and the review's own reason repeated the item. Now: name a Yes/No fix
   * only when it is one and differs from the mark; otherwise ask to confirm.
   */
  const yn = (v) => (/^\s*yes\s*$/i.test(String(v || '')) ? 'Yes' : /^\s*no\s*$/i.test(String(v || '')) ? 'No' : '');
  const markedYN = yn(marked) || (/^\s*(blank|left blank|unanswered|)\s*$/i.test(String(marked || '')) ? 'blank' : 'other');
  const askFix = (defaultYes) => {
    const want = yn(f.should_be) || (defaultYes ? 'Yes' : '');
    return want && markedYN !== 'other' && markedYN !== want ? `Could you update it to ${want}?` : 'Could the seller confirm or correct it?';
  };
  const itemRx = item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const whyOnce = item ? why.replace(new RegExp(`^(?:${String(f.form || '').trim()}\\s+)?${itemRx}\\s+is\\s+marked\\s+[^,;]+[,;]?\\s*(?:but|yet)?\\s*`, 'i'), '') : why;
  if (t === 'inconsistent' && f.other_form) {
    return `${ref} is marked ${marked}, which does not match ${dashless(f.other_form)}${why ? ` (${why})` : ''}. Could you update it so the two agree?`;
  }
  if (t === 'document' && f.document) {
    const ask = askFix(true);
    // Not a plain Yes/No fix: say what the document shows, not just that it exists.
    if (/confirm/.test(ask) && whyOnce) return `${ref}: ${whyOnce} (${dashless(f.document)}). ${ask}`;
    return `${ref} is marked ${marked}, but ${dashless(f.document)} is in the package. ${ask}`;
  }
  if (t === 'transaction' && f.source) {
    return `${ref} is marked ${marked}, but ${dashless(f.source)} ${verbFor(f.source)} otherwise. Could you update it to match?`;
  }
  const ask = askFix(false);
  if (/confirm/.test(ask)) return `${ref}: ${whyOnce || why}. ${ask}`;
  return `${ref} is marked ${marked}, but ${whyOnce || why}. ${ask}`;
}


/** "TDS C12, TDS C14, SPQ 6G" -> "TDS C12 and C14, and SPQ 6G". */
function joinRefs(flags) {
  const byForm = new Map();
  for (const f of flags) {
    const form = String(f.form || '').trim();
    if (!byForm.has(form)) byForm.set(form, []);
    byForm.get(form).push(String(f.item || '').trim());
  }
  const and = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
  const parts = [...byForm].map(([form, items]) => `${form ? `${form} ` : ''}${and(items.filter(Boolean))}`.trim());
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

/**
 * ONE FACT, ONE LINE. Marked-answer flags that rest on the same reason, the same
 * marking and the same requested answer become a single line naming every item.
 * Anything else (a blank, a missing explanation) keeps its own line, because each
 * of those is its own ask. Order follows the first flag of each group.
 */
/**
 * EVERY "IT IS IN AN HOA" LINE IS ONE QUESTION. 100 Example Ave: the seller names
 * Hollywoodland Homeowners Association, and TDS C12/C14, SPQ 6G/14A/14C and
 * SPQ 14D/14F each came out as its own "is in an HOA, so mark Yes" line. That
 * one fact, repeated, is what the agent read as AI, and it may not even hold:
 * Hollywoodland looks like a voluntary neighborhood group, and Megan's sheet
 * says no HOA. So it is asked once, as a question, naming every item.
 */
const RX_HOA = /\bHOA\b|home\s*owners?['\u2019]?\s+association|owners?['\u2019]?\s+association/i;
const isHoaFlag = (f) => !!f && String(f.should_be || '').toLowerCase() === 'yes'
  && RX_HOA.test(`${f.reason || ''} ${f.source || ''}`)
  && !['detail_incomplete', 'verify_mismatch', 'entity_signer', 'seller_signature_missing', 'yes_no_explanation',
    'unanswered', 'explanation_unclear', 'explanation_misplaced'].includes(f.issue);
function hoaName(flags) {
  for (const f of flags) {
    const m = `${f.reason || ''} ${f.source || ''}`.match(/((?:[A-Z][\w'\u2019&.-]*\s+){1,5}(?:Home\s*Owners?|Homeowners?)['\u2019]?\s+Association)/);
    if (m) return m[1].trim();
  }
  return '';
}
function hoaQuestion(flags) {
  const name = hoaName(flags);
  return `Is ${name ? `the ${name}` : 'the association the seller lists'} a mandatory HOA? If so, ${joinRefs(flags)} should be marked Yes.`;
}

/**
 * AN EXPLANATION THAT SAYS WHAT HAPPENED IS AN ANSWER. A past deal re-run
 * (2026-10-09): SPQ 11D "rodent extermination by exterminator" was chased for
 * not saying when, or which exterminator. The SPQ does not ask that, and to an
 * agent who had already asked whether this was AI it is the nitpick that
 * proves it. Megan: "lets stop this automatically". The prompt says so (b4);
 * this drops what still gets through, by its own stated reason.
 */
const RX_ONLY_WANTS_MORE = /\b(does\s+not|doesn['\u2019]?t|did\s+not|fails?\s+to)\s+(state|say|specify|indicate|include|mention|identify|name|list|give|provide)\b[^.;]*\b(when|date|year|who|which|whom|company|vendor|contractor|exterminator|plumber|roofer|cost|amount|how\s+much|permit)/i;
const RX_NO_DETAIL = /\b(no|without\s+(a|the|any))\s+(date|year|vendor|company|contractor|details?|timeframe|cost)\b/i;
/**
 * SPQ 7E (BUILT BEFORE 1978) NEEDS AN EXPLANATION ONLY WHEN 7E(1) OR 7E(2) IS
 * YES, i.e. renovations disturbed lead paint. Megan, 2026-10-09: "we dont need
 * an explanation if the following are No". 100 Example Ave chased a plain Yes. The
 * prompt says so (b5); this drops a 7E flag whose reason does not say (1) or
 * (2) is Yes.
 */
const RX_7E_SUB_YES = /7E\s*\(?\s*[12]\s*\)?[^.;]*\byes\b|\(\s*[12]\s*\)[^.;]*\b(is|are|marked|checked)\s+yes\b|renovat[^.;]*\b(marked|checked|is)\s+yes\b/i;
const isFactOnlyYes = (f) => !!f && f.issue === 'yes_no_explanation'
  && /^spq$/i.test(String(f.form || '').trim()) && /^7E$/i.test(String(f.item || '').trim())
  && !RX_7E_SUB_YES.test(String(f.reason || ''));

// PAIRS NEVER ASKED AGAINST EACH OTHER (SPQ 8A / TDS II B, the same question; TDS C1 / SPQ 10B, different
// questions) are data now: lib/form-conditions PAIRS_NEVER_ASKED, pairNeverAsked (group 2, 2026-12-04).
const { pairNeverAsked } = require('./lib/form-conditions');

/**
 * MAINTENANCE IS NOT AN ADMISSION OF A PROBLEM. A past deal (2026-10-21):
 * "SPQ 13E is marked No, but the SPQ addendum discloses backyard sprinkler
 * irrigation lines redone and pool equipment replaced in 2014" and "SPQ 11D is
 * marked No, but the seller discloses monthly MOXI pest control". Megan: "just
 * because they re-did the sprinklers and pool equipment doesn't mean there were
 * issues"; "this is a reach, because 11D is asking for eradication". The prompt
 * says so (rule d); this catches what still gets through. Borderline by design
 * (11D's form text does say "treatment"), so it is ROUTED TO CHECK BEFORE
 * SENDING, never dropped: Megan sees it and decides, the agent never does.
 * A reason that names an actual problem (leak, termites, damage...) is chased.
 */
/**
 * SPQ 19B IS NEVER CHASED. It is the "(IF CHECKED) ADDITIONAL COMMENTS: the
 * attached addendum contains an explanation" box. When the addenda are in the
 * package the seller has done the substance, and asking them to tick the box
 * is noise. A past deal (2026-10-22): "SPQ 19B is marked blank, but Text
 * Overflow Addendum No. 1 through No. 5 ... is in the package. Could you update
 * it to Yes?" - Megan: the incorrect note. A past deal raised it too.
 */
const isSpq19B = (f) => !!f && /^spq$/i.test(String(f.form || '').trim())
  && /^19\s*\(?\s*B\s*\)?$/i.test(String(f.item || '').trim());

/**
 * MEGAN'S WILSON CUTS (2026-10-23: removed from her email to
 * the agent; "I just dont want to look like a psycho TC"). Routed to CHECK
 * BEFORE SENDING, never chased. Matched on what the finding is ABOUT, not on
 * one sentence, because the review never words it the same way twice.
 */
const RX_EFFICIENCY = /\b7\s*B\b|tankless|solar|energy|efficien|insulat|low[- ]flow|dual[- ]pane/i;
const is7ACoveredBy7B = (f) => !!f && /^spq$/i.test(String(f.form || '').trim()) && /^7\s*A$/i.test(String(f.item || '').trim())
  && f.issue === 'answer_contradicts_package' && RX_EFFICIENCY.test(`${f.reason || ''} ${f.document || ''}`);
const RX_RECORD = /\bpermit|\brecords?\b|finaled|buildfax|county|assessor/i;
const RX_DATEISH = /\b(?:19|20)\d\d\b|\b\d{1,2}\/\d{2,4}\b|years? old|\bage\b|install/i;
const isSolarDateVsRecord = (f) => !!f && /^solar$/i.test(String(f.form || '').trim())
  && f.issue === 'answer_contradicts_package' && RX_RECORD.test(`${f.reason || ''} ${f.document || ''}`) && RX_DATEISH.test(String(f.reason || ''));
const isMeteringTierWording = (f) => !!f && /^solar$/i.test(String(f.form || '').trim())
  && /^3\s*B\s*\(?2\)?\s*\(?A\)?$/i.test(String(f.item || '').trim());
const WILSON_CUTS = [
  [is7ACoveredBy7B, 'work that 7B (energy or water efficiency) already covers'],
  [isSolarDateVsRecord, 'a seller estimate of the solar system\'s age or install date vs a permit record'],
  [isMeteringTierWording, 'the seller\'s wording of the net metering tier'],
];

/** 17F/17G answer finding on a condo (brushExempt = unit-numbered address). See reconcileAndCallback. */
const isCondoBrushFlag = (f, brushExempt) => !!brushExempt && !!f && /^spq$/i.test(String(f.form || '').trim())
  && /^17\s*\(?[FG]\)?$/i.test(String(f.item || '').trim())
  && (f.issue === 'answer_contradicts_package' || /should be yes|update it to yes|agree/i.test(String(f.reason || '')));

/**
 * SPQ 6H (insurance claims) EXPLAINED BY A CLAIM, LAWSUIT OR SETTLEMENT.
 * A past deal (2026-10-22): "6H is marked Yes but no insurance claim is
 * described; the item 6 explanation describes only a settled landlord and
 * tenant lawsuit". Megan: "i think that is the insurance claim". The seller
 * explained it; the review read "insurance claim" too literally. Routed to
 * CHECK BEFORE SENDING, not chased.
 */
// 2026-10-23, a past deal again: the strip of the question's own title ran to
// the next period, and the review wrote ONE long sentence ("6H (insurance
// claims within the past 5 years) is marked Yes, but the only item 6
// explanation describes a settled landlord and tenant lawsuit ..."), so the
// word "lawsuit" was stripped with it and the line went to the agent. Strip
// only the title, and accept the "unclear" wording too. Megan: "the lawsuit is
// the insurance claim".
const RX_6H_TITLE = /insurance\s+claims?\s+(?:with)?in\s+the\s+(?:past|last)\s+\w+\s+years?\)?/ig;
const isClaimExplained6H = (f) => !!f && (f.issue === 'yes_no_explanation' || f.issue === 'explanation_unclear')
  && /^spq$/i.test(String(f.form || '').trim()) && /^6\s*H$/i.test(String(f.item || '').trim())
  && /\b(lawsuit|suit|litigation|claim|settle\w*|damages)\b/i.test(String(f.reason || '').replace(RX_6H_TITLE, ''));

/**
 * A MARKED QUESTION WITH A BLANK FOLLOW-UP IS ANSWERED. A past deal
 * (2026-10-22): "SPQ 9A and 11D were left unanswered" - both marked Yes; blank
 * were 9A's federal-flood follow-up (not flood relief) and 11D's "when and by
 * whom" line (explanation covers it). Megan: "both are answered". Prompt rule
 * above; this drops what still gets through when the reason points at the
 * follow-up line rather than the main box.
 */
const isBlankFollowUpOnly = (f) => !!f && f.issue === 'unanswered'
  && /^spq$/i.test(String(f.form || '').trim())
  && ((/^9\s*A$/i.test(String(f.item || '').trim()) && /flood|conditioned|follow|sub-?question|if\s+yes/i.test(String(f.reason || '')))
    || (/^11\s*D$/i.test(String(f.item || '').trim()) && /when\s+and\s+by\s+whom|by\s+whom|follow|if\s+so/i.test(String(f.reason || ''))));

const PROBLEM_QUESTIONS = /^(8A|11B|11C|11D|13A|13E)$/i;
const RX_UPKEEP = /\b(pest\s*control|exterminat\w*\s+service|service[ds]?|servicing|maintenance|maintained|routine|regular(ly)?|monthly|quarterly|weekly|bi-?weekly|annual(ly)?|preventi\w+|replaced|replacement|redone|re-?done|upgraded?|upgrades|new\b|installed|remodel\w*|renovat\w*|updated)\b/i;
const RX_ACTUAL_PROBLEM = /\b(leak\w*|crack\w*|broken|break|fail\w*|damag\w*|defect\w*|infest\w*|termite\w*|rodent\w*|rats?|mice|mouse|roach\w*|bed\s*bugs?|mold|mildew|rot|dry\s*rot|flood\w*|malfunction\w*|not\s+working|stopped\s+working|backed?\s+up|clog\w*|settl\w*|problem\w*|issues?)\b/i;
function isUpkeepNotProblem(f) {
  if (!f || f.issue !== 'answer_contradicts_package') return false;
  if (!/^spq$/i.test(String(f.form || '').trim())) return false;
  if (!PROBLEM_QUESTIONS.test(String(f.item || '').replace(/\s+/g, ''))) return false;
  if (String(f.should_be || '').toLowerCase() !== 'yes') return false;
  // What the package said. Not the item's own wording ("problems with pests"),
  // which would match RX_ACTUAL_PROBLEM on every flag.
  const evidence = String(f.reason || '')
    .replace(/\b(asks?|which\s+asks?|covers?|is\s+about)\b[^.;]*/gi, '')
    .replace(/\bcould\s+you[^.;]*/gi, '');
  return RX_UPKEEP.test(evidence) && !RX_ACTUAL_PROBLEM.test(evidence);
}

// THE EXPLANATION IS THERE, IT JUST DOES NOT SAY WHICH / WHEN / WHO / HOW.
// A past deal (2026-10-12): SPQ 8E(1) "does not identify which utilities or
// meters are separate", SPQ 18F "does not state how any tenancy ended". Megan:
// "a little drastic, lets chill those out". Only a wh- question counts: SPQ 7D
// "does not address painting" names a missing TOPIC and is still chased.
const RX_EXPLAINED = /\bexplanation\b[^.]*\b(states?|says?|describes?|lists?|mentions?|notes?|explains?|reads?)\b|\bexplained\b/i;
const RX_WANTS_WH = /\b(does\s+not|doesn['\u2019]?t|did\s+not|without|fails?\s+to|no)\s+(identify|identifying|specify|specifying|state|stating|say|saying|explain|explaining|clarify|indicate|indicating|detail|describe)\s+(which|when|who|whom|how|what|whether|where|the\s+(date|year|vendor|company|contractor|cost|amount|reason))\b/i;
function wantsDetailOnly(f) {
  if (!f) return false;
  const r = String(f.reason || '');
  if (f.issue === 'explanation_unclear') return RX_ONLY_WANTS_MORE.test(r) || RX_NO_DETAIL.test(r) || RX_WANTS_WH.test(r);
  if (f.issue === 'yes_no_explanation') return RX_EXPLAINED.test(r) && RX_WANTS_WH.test(r);
  return false;
}

function groupReviseLines(flags) {
  const lines = [...new Set((flags || []).filter((f) => f && f.fixed_line).map((f) => f.fixed_line))];
  flags = (flags || []).filter((f) => f && !f.fixed_line);
  const groups = new Map();
  const hoa = (flags || []).filter(isHoaFlag);
  if (hoa.length >= 2) flags = (flags || []).filter((f) => !hoa.includes(f));
  const groupable = (f) => !['detail_incomplete', 'verify_mismatch', 'entity_signer', 'seller_signature_missing',
    'yes_no_explanation', 'unanswered', 'explanation_unclear', 'explanation_misplaced'].includes(f.issue) && !f.other_form && !f.document;
  for (const f of flags || []) {
    if (!f) continue;
    if (!groupable(f)) { lines.push({ one: f }); continue; }
    const basis = (f.source ? `src:${dashless(f.source)}` : reasonOf(f)).toLowerCase().replace(/\s+/g, ' ');
    const key = `${basis}|${f.marked || 'No'}|${f.should_be || ''}`;
    if (!groups.has(key)) { groups.set(key, []); lines.push({ key }); }
    groups.get(key).push(f);
  }
  // Every question left with no answer is ONE ask: "SPQ 6A, 6B and 6K were left
  // unanswered" reads like a person; three identical lines read like a machine.
  // Yes/No questions only ("6A", "13B(2)", "C12"); a blank APN or date is not one.
  const blanks = lines.filter((x) => x.one && x.one.issue === 'unanswered' && /^(\d+[A-Z]|[A-Z]\d+)/i.test(String(x.one.item || '').trim()));
  if (blanks.length >= 2) {
    const first = lines.indexOf(blanks[0]);
    for (const b of blanks) lines.splice(lines.indexOf(b), 1);
    lines.splice(first, 0, { blankGroup: blanks.map((b) => b.one) });
  }
  const out = lines.map((x) => {
    // A fixed line (the ADU header box, in Megan's words) is its own text, as is (crashed every package carrying one; found by tests/run.js, 2026-12-02).
    if (typeof x === 'string') return x;
    if (x.blankGroup) return `${joinRefs(x.blankGroup)} were left unanswered. Could the seller mark Yes or No on those?`;
    if (x.one) return reviseLineFor(x.one);
    const g = groups.get(x.key);
    if (g.length === 1) return reviseLineFor(g[0]);
    const f = g[0];
    const marked = f.marked || 'No';
    const basis = f.source ? `${dashless(f.source)} ${verbFor(f.source)} otherwise` : reasonOf(f);
    const to = f.should_be ? ` to ${f.should_be}` : '';
    return `${joinRefs(g)} are marked ${marked}, but ${basis}. Could you update those${to}?`;
  });
  if (hoa.length >= 2) out.unshift(hoaQuestion(sortFlags(hoa)));
  return out;
}

function sortFlags(list) {
  return (list || []).slice().sort((a, b) => {
    const [ra, ta] = formRank(a && a.form);
    const [rb, tb] = formRank(b && b.form);
    if (ra !== rb) return ra - rb;
    if (ta !== tb) return ta < tb ? -1 : 1;
    return compareNatural(a && a.item, b && b.item);
  });
}

// Merge two form lists, de-duping on code (case-insensitive), then name.
// THE NEWER COPY OF A FORM WINS THE SLOT.
//
// This deduped on form code and kept the FIRST copy seen. A prior sale's TDS and
// this seller's TDS share a code, so whichever arrived first owned the slot - and
// when a Dropbox folder of historical disclosures was read before the attachments,
// that was the old one. The vintage partition would then quarantine the only copy
// of the TDS on record and report it as never received, with the current seller's
// copy already discarded here.
//
// A DATED copy also beats an undated one, even when the dated copy is older: an
// undated form reads as current by default, so keeping it would throw away the
// one piece of evidence that could place the form in an earlier transaction.
function mergeForms(a, b) {
  const at = new Map();
  const out = [];
  for (const f of [...(a || []), ...(b || [])]) {
    if (!f) continue;
    const key = (f.code || f.name || '').toLowerCase();
    if (!key) continue;
    if (!at.has(key)) { at.set(key, out.length); out.push(f); continue; }
    const i = at.get(key);
    const kept = parseSignedDate(out[i].signed);
    const incoming = parseSignedDate(f.signed);
    if (incoming != null && (kept == null || incoming > kept)) out[i] = f;
  }
  return out;
}

// ----------------------------------------------------------------------------
// THE SAME FORM ARRIVING TWICE IN ONE DELIVERY.
//
// A listing side's NHD / Wildfire vendor report ships BLANK copies of the FHDS
// and the DSDT as attachments. Those are templates, not the seller's form, but
// the answer review sees a real FHDS with empty sections and correctly reports
// it empty. On a past deal (2026-09-14) that put two lines into the chase
// email, "the FHDS is present but Section 2 / Section 3 is not completed", while
// the SIGNED FHDS sat complete in the disclosure packet, in a different
// document, raising no flag at all. Nothing hallucinated: the model reviewed a
// blank form that was never the seller's.
//
// The signal is entirely local and needs no filename guessing: the same form was
// identified in more than one document of this delivery, and at least one of
// those documents did NOT flag it. The unflagged copy is the executed one.
//
// SCOPED TO SECTION-COMPLETENESS FLAGS on purpose (item "Section 2", "Section
// 3", "Section III"). Those assert that a whole block is unfilled, which is a
// property of WHICH COPY you are holding. A content flag, e.g. the TDS built-in
// BBQ contradiction, is about an answer the seller actually wrote and must never
// be suppressed by the existence of a second copy.
//
// These are NOT dropped. They move to VERIFY, the same destination the
// explanation-on-addendum flags use, because "two copies of this form arrived
// and they disagree" is a question for a person: not something to chase an agent
// over, and not something to discard in silence. This file's history includes a
// No sailing through unnoticed; the fix for a false positive is never a silent
// delete.
// ----------------------------------------------------------------------------
const RX_SECTION_ITEM = /^\s*(?:section|paragraph)\b/i;

// ----------------------------------------------------------------------------
// A CITED ATTACHMENT THE REVIEW COULD NOT SEE IS NOT A MISSING ATTACHMENT.
//
// The answer review is handed the SELECTED Q&A pages, routinely ~14 of 66. The
// explanation sheets and renovation lists a Yes answer points to are usually in
// the other 52. So when the review says "the explanation refers to an attached
// renovations list that is not in the package", it is reporting what it could
// see and drawing a conclusion it has no standing to draw. On a past deal
// that produced seven chase lines for explanations the seller had written and
// signed, all sitting in the packet on pages nobody rendered.
//
// The prompt now forbids the claim (see (b3)), but a prompt is a request and this
// review is nondeterministic: the same 14 images produced 1 flag one day and 8
// the next. So the guarantee is here, deterministically. A flag that BOTH cites
// an attachment AND asserts it is absent routes to VERIFY, where a human who can
// open the whole package decides.
//
// BOTH conditions are required. "no explanation is provided" on its own stays a
// chase: that is about the form itself, which the review did see, and it is what
// validateAddendumFlags emits after checking real addendum entries.
// ----------------------------------------------------------------------------
const RX_CITES_ATTACHMENT = /\b(?:attach(?:ed|ment|ments)|addendum|addenda|exhibit|supplement|renovations?\s+list|improvements?\s+list|separate\s+(?:sheet|page|list))\b/i;
// The claim that the cited attachment is NOT THERE, in any wording (made general 2026-12-04, group 2; it was
// widened once to a 100-character window for one deal's sentence): "not included / not attached / not in the
// package", "missing", "cannot be found", "nowhere in", or the phrase "no attachment / no list / no addendum /
// no sheet / no exhibit" itself. Never a claim about what an attachment SAYS ("Addendum 1 does not describe
// the service" stays an ask): only its presence.
const RX_ASSERTS_ABSENT = /\bnot\s+(?:in\b|included|attached|present|enclosed|found|part\s+of|provided)|\b(?:is|are)\s+missing\b|\bwas\s+not\s+(?:included|attached|provided|sent)\b|\bcannot\s+be\s+found\b|\bnowhere\s+in\b|\bno\s+(?:attachment|attached\s+\w+|list|addendum|sheet|exhibit)s?\b/i;

// "NO C.A.R. FORM SOLAR IS INCLUDED" WHEN IT IS (100 Example St, 2026-11-02:
// SPQ 8B chased for a SOLAR form that was in the package, and the same review
// flagged six of its items). Identify saw the form, so the claim is wrong.
// Returns the form code the flag says is missing when the package has it.
const RX_FORM_MISSING = /\bno\s+(?:C\.?A\.?R\.?\s+)?(?:Form\s+)?([A-Z][A-Z0-9-]{1,11})\b[^.;]*?\b(?:is|was|are|were)?\s*(?:included|attached|provided|enclosed|in\s+(?:the|this)\s+package)/i;
const RX_FORM_NOT_INCLUDED = /\b(?:C\.?A\.?R\.?\s+)?Form\s+([A-Z][A-Z0-9-]{1,11})\s+(?:is|was)\s+not\s+(?:included|attached|provided|enclosed|in\s+(?:the|this)\s+package)/i;
function claimsPresentFormMissing(flag, presentCodes) {
  if (!flag || !presentCodes || !presentCodes.size) return '';
  const reason = String(flag.reason || '');
  for (const rx of [RX_FORM_MISSING, RX_FORM_NOT_INCLUDED]) {
    const m = reason.match(rx);
    const code = m && m[1].toUpperCase();
    if (code && presentCodes.has(code)) return code;
  }
  return '';
}

// WHAT AN ITEM ASKS ABOUT (TDS C8: flooding, drainage, grading; never water inside the house) is data now:
// lib/form-conditions ITEM_SUBJECTS, offItsSubject, keptToItsSubject (group 2, 2026-12-04).
const { offItsSubject, keptToItsSubject } = require('./lib/form-conditions');

function citesAnUnseenAttachment(flag) {
  if (!flag) return false;
  const reason = String(flag.reason || '');
  return RX_CITES_ATTACHMENT.test(reason) && RX_ASSERTS_ABSENT.test(reason);
}

// Every name a batch's forms are known by, lowercased: identify returns a code
// ("FHDS") for C.A.R. forms and only a name for the rest.
function formKeysOf(forms) {
  const out = new Set();
  for (const f of forms || []) {
    for (const v of [f && f.code, f && f.name]) {
      const k = String(v == null ? '' : v).trim().toLowerCase();
      if (k) out.add(k);
    }
  }
  return out;
}

function sectionFlagsFor(flags, formKey) {
  return (flags || []).filter((g) => g
    && String(g.form || '').trim().toLowerCase() === formKey
    && RX_SECTION_ITEM.test(String(g.item || '')));
}

// Mutates the flag objects in place (callers hold the same references via
// concat) and returns a summary for logging.
function markContestedSectionFlags(perBatch) {
  const contested = [];
  if (!Array.isArray(perBatch) || perBatch.length < 2) return contested;
  const keysPer = perBatch.map((b) => formKeysOf(b.forms));

  for (let i = 0; i < perBatch.length; i++) {
    for (const flag of perBatch[i].flags || []) {
      if (!flag || !RX_SECTION_ITEM.test(String(flag.item || ''))) continue;
      const formKey = String(flag.form || '').trim().toLowerCase();
      if (!formKey) continue;

      // Which OTHER documents here carry this form, and did any of them pass it
      // without a section flag of its own?
      const clean = [];
      for (let j = 0; j < perBatch.length; j++) {
        if (j === i || !keysPer[j].has(formKey)) continue;
        if (!sectionFlagsFor(perBatch[j].flags, formKey).length) clean.push(...(perBatch[j].docs || []));
      }
      if (!clean.length) continue;

      flag.issue = 'duplicate_form_copy';
      flag.document = (perBatch[i].docs || []).join(', ');
      flag.other_document = clean.join(', ');
      contested.push(`${flag.form} ${flag.item} (blank in ${flag.document || '?'}, `
        + `complete in ${flag.other_document})`);
    }
  }
  return contested;
}

// Identify across MANY docs (e.g. 22 PDFs from one unzipped attachment bundle) by
// batching them under Claude's request-size limit, identifying each batch, and
// merging the forms. The first non-empty address wins. One unzipped bundle can
// easily exceed 32MB of base64 in a single request, so batching is required.
// Run BOTH passes over one batch concurrently (latency ~ the slower of the two)
// and combine into the shape callers already expect.
async function identifyAndReview(batch) {
  // The two passes are INDEPENDENT: identify records which forms arrived (the core job), review
  // audits seller answers (a secondary check). They ran under one Promise.all, so a review throw
  // rejected the whole thing and discarded identify's forms — which is exactly how a 455-page
  // packet that overflowed the answer review erased its own already-identified forms. allSettled
  // decouples them: identify's result stands even if review fails, and a failed review degrades to
  // zero flags plus an `incomplete` marker instead of taking the delivery down.
  const [ids, ans] = await Promise.allSettled([identifyForms(batch), reviewAnswers(batch)]);
  if (ids.status === 'rejected') throw ids.reason;   // identify is essential; without forms there is nothing to record
  return combineIdentifyReview(ids.value, ans);
}

// identify's result + review's SETTLED outcome -> the per-batch shape. Shared by
// identifyAndReview and the job pipeline, which runs the two as separate saved
// steps (lib/intake-job.js) so a slow review can never take identify down with it.
function combineIdentifyReview(idr, ans) {
  let ansr;
  if (ans.status === 'fulfilled') {
    ansr = ans.value;
  } else {
    console.warn(`[disclosure-intake] answer review failed (forms still recorded): ${ans.reason && ans.reason.message}`);
    ansr = { responseFlags: [], keyAnswers: { ...EMPTY_KEY_ANSWERS }, dropped: [], incomplete: true };
  }
  return {
    propertyAddress: idr.propertyAddress || '',
    forms: idr.forms || [],
    responseFlags: ansr.responseFlags || [],
    keyAnswers: ansr.keyAnswers || { ...EMPTY_KEY_ANSWERS },
    dropped: [...(idr.dropped || []), ...(ansr.dropped || [])],
    reviewIncomplete: !!ansr.incomplete,
  };
}

/**
 * Across the WHOLE delivery: is there an earthquake statement outside a guide
 * booklet? If so, every booklet's blank copy is skipped. Decided before the
 * documents are batched, because on a past deal the booklet and the filled
 * statement landed in different batches and neither batch could see the other.
 * The page texts are kept on each doc so the answer review does not extract
 * them a second time. Only multi-page PDFs are read: the picker reviews short
 * ones whole and never consults their text.
 */
async function markEqBookletStatements(docs) {
  let standalone = false;
  const withBooklet = [];
  // Statement pages per document, for the vendor-copy rule below.
  const stmtByDoc = [];
  let dedicated = null;
  for (const d of docs) {
    try {
      const buf = Buffer.from(d.base64 || '', 'base64');
      const texts = await pdfPageTexts(buf);
      if (!texts.length) continue;
      if (texts.length > QA_REVIEW_ALL_MAX_PAGES) d._texts = texts;
      d._isAddendum = isAddendumFile(texts.map((p) => p.text));   // see isExplanationSheet
      const eq = eqStatementLayout(texts);
      if (eq.standaloneStatementPages.length) standalone = true;
      if (eq.standaloneStatementPages.length) stmtByDoc.push({ d, pages: eq.standaloneStatementPages });
      // A file that IS the statement: it opens on the form.
      if (!dedicated && eq.standaloneStatementPages.includes(1)) dedicated = d;
      // A booklet counts even when its statement page has no text layer. On
      // A past deal (2026-10-21) the guide's blank statement was an image
      // (p75 of 127), so it was never detected here, the skip never fired, and
      // the image path reviewed the blank copy: nine false "left unanswered"
      // flags while the seller's own copy (a separate file) was fully answered.
      if (eq.bookletStatementPages.length || eq.runs.length) withBooklet.push(d);
    } catch (err) {
      console.warn(`[disclosure-intake] earthquake-booklet scan skipped "${d.name}": ${err.message}`);
    }
  }
  /**
   * VENDOR COPIES. A past deal (2026-10-22): besides the booklet's blank,
   * MyNHD bundled a third, BLANK statement as page 4 of its 5-page "Natural
   * Hazard Disclosure Receipt". The seller's own, fully answered statement was
   * its own file (04), so the nine "left unanswered" flags came from a form the
   * seller was never meant to fill. When a document IS the statement (opens on
   * it), a statement page tucked inside ANOTHER document is a vendor copy and
   * is not reviewed. With no such file (a single combined packet), nothing is
   * skipped: the embedded copy may be the only one.
   */
  if (dedicated) {
    for (const { d, pages } of stmtByDoc) {
      if (d === dedicated) continue;
      const embedded = pages.filter((n) => n !== 1);
      if (!embedded.length) continue;
      d._skipPages = [...new Set([...(d._skipPages || []), ...embedded])];
      console.log(`[disclosure-intake] earthquake statement is its own file (${dedicated.name}); the copy on `
        + `page(s) ${embedded.join(', ')} of ${d.name} is a vendor copy and will not be reviewed`);
    }
  }
  if (standalone && withBooklet.length) {
    for (const d of withBooklet) d._skipBookletStatement = true;
    console.log(`[disclosure-intake] earthquake statement delivered separately; the blank copy inside `
      + `${withBooklet.map((d) => d.name).join(', ')} will not be reviewed`);
  }
}

// A seller's explanations sheet is EVIDENCE FOR OTHER FORMS, not a form in its own right, so it
// must be in the SAME request as the form it explains or it may as well not exist.
//
// Batching splits documents by payload size. On 8 Willow Way that put the SPQ alone in batch 2/2
// while the sheet carrying its explanations stayed in batch 1/2. The review then read the SPQ's
// Yes answers, found no explanation anywhere IN THAT REQUEST, and would have chased the seller
// for answers they had already written and signed. Cross-document reasoning cannot survive a
// batching rule that only thinks about bytes.
//
// So carry these sheets into EVERY batch. They run one or two pages, and the duplicate tokens
// cost far less than sending a seller a list of questions they already answered.
//
// Detected by what the file SAYS (isAddendumFile, set by markEqBookletStatements, which reads every
// document's text before batching) or by a file name with "explanation" in it. By name alone
// (until 2026-12-11) a typed "Addendum to SPQ" was left in the other batch, and the review asked the
// seller to explain a Yes the addendum explained. A SCANNED addendum has no text to read: only its
// name can place it, and markUnseenAddendum below catches the rest.
const EXPLANATION_SHEET_MAX_B64 = 4 * 1024 * 1024;
const isExplanationSheet = (d) => (d._isAddendum === true || /explanation/i.test(String(d.name || '')))
  && (d.base64 || '').length <= EXPLANATION_SHEET_MAX_B64;

async function identifyFormsChunked(docs) {
  if (docs.length <= 1) return identifyAndReview(docs);
  const batches = await planBatches(docs);
  const outcomes = [];
  for (let i = 0; i < batches.length; i++) {
    // Isolate each batch: one batch throwing (a corrupt doc, an API error) must not discard the
    // forms other batches already identified. A skipped batch is logged loud and its forms are
    // simply absent from the received set — visible, never a silent wipe of the whole delivery.
    try {
      outcomes.push({ ok: true, r: await identifyAndReview(batches[i]) });
    } catch (err) {
      outcomes.push({ ok: false, err });
    }
  }
  return mergeBatchResults(batches, outcomes);
}

// How a delivery is split into requests. Exported for the job pipeline, which
// runs each batch as its own saved step. A single document is one batch, with no
// earthquake-booklet scan (identifyFormsChunked never ran it for one document).
async function planBatches(docs) {
  if (docs.length <= 1) return [docs];
  await markEqBookletStatements(docs);
  const MAX_BATCH_B64 = 18 * 1024 * 1024; // keep each request well under the 32MB cap
  const MAX_BATCH_DOCS = 10;              // and bounded on page/doc count

  const sheets = docs.filter(isExplanationSheet);
  const sheetsSize = sheets.reduce((n, d) => n + (d.base64 || '').length, 0);
  // Only replicate when the sheets are genuinely small; otherwise they would eat the request
  // budget and force more batches than they save.
  const carry = sheets.length && sheetsSize <= MAX_BATCH_B64 / 2 && sheets.length < MAX_BATCH_DOCS;
  const rest = carry ? docs.filter((d) => !isExplanationSheet(d)) : docs;
  const budgetB64 = carry ? MAX_BATCH_B64 - sheetsSize : MAX_BATCH_B64;
  const budgetDocs = carry ? MAX_BATCH_DOCS - sheets.length : MAX_BATCH_DOCS;

  const batches = [];
  let cur = [], curSize = 0;
  for (const d of rest) {
    const sz = (d.base64 || '').length;
    if (cur.length && (cur.length >= budgetDocs || curSize + sz > budgetB64)) {
      batches.push(cur); cur = []; curSize = 0;
    }
    cur.push(d); curSize += sz;
  }
  if (cur.length) batches.push(cur);
  if (!batches.length && carry) batches.push([]);   // sheets only: still review them

  if (carry) {
    for (let i = 0; i < batches.length; i++) batches[i] = batches[i].concat(sheets);
    console.log(`[disclosure-intake] carrying ${sheets.length} explanation sheet(s) into all `
      + `${batches.length} batch(es) so every form is reviewed alongside its explanations: `
      + sheets.map((d) => d.name).join(', '));
  }
  return batches;
}

/**
 * A REVIEW THAT NEVER SAW THE ADDENDUM CANNOT SAY NOTHING EXPLAINS A YES
 * (Megan, 2026-12-11). Addenda are carried into every batch; when one could
 * not be (a scan with a plain file name, a stored review from before), a TDS or
 * SPQ "no explanation" from a batch without it is marked here, and goes to
 * "Needs a human glance" instead of the listing agent.
 */
function markUnseenAddendum(perBatch) {
  const addenda = perBatch.map((b) => (b.forms || []).filter(isAddendumForm));
  perBatch.forEach((b, i) => {
    if (addenda[i].length) return;
    const elsewhere = addenda.flat();
    if (!elsewhere.length) return;
    // The seller's own addendum is the likelier place; an ADM or TOA is named otherwise.
    const best = elsewhere.find((f) => !/^(ADM|TOA|APD)$/i.test(String(f.code || ''))) || elsewhere[0];
    for (const f of b.flags || []) {
      if (f && f.issue === 'yes_no_explanation' && /^(TDS|SPQ)$/i.test(String(f.form || '').trim())) {
        f.addendum_unseen = String(best.name || '').replace(/\s*\([^)]*\)\s*$/, '').trim() || 'the addendum';
      }
    }
  });
}

// outcomes[i] = { ok: true, r } (identifyAndReview's shape) or { ok: false, err }.
function mergeBatchResults(batches, outcomes) {
  let allForms = [], address = '', dropped = [], responseFlags = [];
  // Per-batch attribution, kept so a section flag can be checked against the OTHER
  // documents in the same delivery. See markContestedSectionFlags above.
  const perBatch = [];
  const keyAnswers = { ...EMPTY_KEY_ANSWERS };
  let anyIncomplete = false;
  for (let i = 0; i < batches.length; i++) {
    const o = outcomes[i] || { ok: false, err: new Error('no result') };
    if (!o.ok) {
      anyIncomplete = true;
      const names = batches[i].map((d) => d.name).join(', ');
      console.error(`[disclosure-intake] identify batch ${i + 1}/${batches.length} FAILED (${o.err && o.err.message}); docs NOT recorded this run: ${names}`);
      continue;
    }
    const r = o.r;
    if (r.reviewIncomplete) anyIncomplete = true;
    allForms = mergeForms(allForms, r.forms);
    if (r.responseFlags && r.responseFlags.length) responseFlags = responseFlags.concat(r.responseFlags);
    // concat copies references, so mutating these flag objects later also updates
    // the copies in responseFlags.
    perBatch.push({
      docs: batches[i].map((d) => d && d.name).filter(Boolean),
      forms: r.forms || [],
      flags: r.responseFlags || [],
    });
    // First batch with a real (non-na) answer wins — the SPQ/TDS live in one batch.
    if (r.keyAnswers) {
      if (keyAnswers.spq_7e === 'na' && r.keyAnswers.spq_7e && r.keyAnswers.spq_7e !== 'na') keyAnswers.spq_7e = r.keyAnswers.spq_7e;
      if (keyAnswers.hoa_any_no === 'na' && r.keyAnswers.hoa_any_no && r.keyAnswers.hoa_any_no !== 'na') keyAnswers.hoa_any_no = r.keyAnswers.hoa_any_no;
      if (keyAnswers.fire_clearance === 'na' && r.keyAnswers.fire_clearance && r.keyAnswers.fire_clearance !== 'na') {
        keyAnswers.fire_clearance = r.keyAnswers.fire_clearance;
        if (r.keyAnswers.fire_clearance_item) keyAnswers.fire_clearance_item = r.keyAnswers.fire_clearance_item;
      }
      keyAnswers.fhds = mergeFhdsAnswer(keyAnswers.fhds, r.keyAnswers.fhds);
      if ((!keyAnswers.tds_section_iii || keyAnswers.tds_section_iii === 'na') && r.keyAnswers.tds_section_iii && r.keyAnswers.tds_section_iii !== 'na') keyAnswers.tds_section_iii = r.keyAnswers.tds_section_iii;
      if (!keyAnswers.fhds_boxes && r.keyAnswers.fhds_boxes) keyAnswers.fhds_boxes = r.keyAnswers.fhds_boxes;
      mergeSpqPrinting(keyAnswers, r.keyAnswers);
    }
    if (!address && r.propertyAddress) address = r.propertyAddress;
    if (r.dropped && r.dropped.length) dropped = dropped.concat(r.dropped);
    console.log(`[disclosure-intake] identify batch ${i + 1}/${batches.length} (${batches[i].length} doc[s]): ${r.forms.length} form(s), ${(r.responseFlags || []).length} response flag(s)`);
  }
  markUnseenAddendum(perBatch);
  const contested = markContestedSectionFlags(perBatch);
  if (contested.length) {
    console.log(`[disclosure-intake] ${contested.length} section flag(s) contested by a second copy of `
      + `the same form in this delivery, routed to VERIFY (NOT chased): ${contested.join('; ')}`);
  }

  return { propertyAddress: address, forms: allForms, responseFlags, keyAnswers, dropped, reviewIncomplete: anyIncomplete };
}

// ----------------------------------------------------------------------------
// Step 2 — reconcile the accumulated received set against the deal's audit list.
// Opus matches shorthand to forms and reasons about conditional/"if any" items.
// ----------------------------------------------------------------------------
// The codes Megan's compliance lists use. 100 Example Ave (2026-10-23): the
// model called BHAA "not a standard CAR form code" in CHECK BEFORE SENDING.
const LIST_CODE_GLOSSARY = [
  'BHAA = Buyer\'s Homeowners\' Association Advisory', 'WFDA = Wildfire Disaster Advisory', 'MCA = Market Conditions Advisory',
  'SBSA = Statewide Buyer and Seller Advisory', 'DIA = Disclosure Information Advisory', 'PSD = Parking and Storage Disclosure',
  'TA = Trust Advisory', 'RCSD-S / RCSD-B = Representative Capacity Signature Disclosure (seller / buyer)',
  'ESD = Exempt Seller Disclosure', 'FHDS = Fire Hardening and Defensible Space disclosure', 'DSDT = Defensible Space Decision Tree',
  'WHSD = Water Heater and Smoke Detector statement', 'WCMD = Water-Conserving Plumbing Fixtures and Carbon Monoxide Detector notice',
  'SFLS = Square Footage and Lot Size disclosure', 'LPD = Lead-Based Paint Disclosure', 'AVID = Agent Visual Inspection Disclosure',
  'AAA = Additional Agent Acknowledgement', 'ABA = Affiliated Business Arrangement disclosure', 'RFR = Receipt for Reports',
  'WBSA = Wooden Balconies and Stairs Addendum', 'SOLAR = Solar Advisory and Questionnaire', 'NHD = Natural Hazard Disclosure',
].join('; ');

// A model remark ABOUT a code ("'BHAA' is not a standard CAR form code") is not
// a check anyone can act on. Kept in verify (Megan decides) but said usefully.
const RX_CODE_REMARK = /not (?:a |an )?(?:standard|valid|recognized|known|real)\b[^.]*\b(?:form|code)|unknown (?:form )?code|unrecognized (?:form )?code/i;
function rewriteCodeRemarks(verify) {
  return (verify || []).map((v) => (v && RX_CODE_REMARK.test(String(v.note || ''))
    ? { ...v, note: 'could not match this to a received form; check by hand whether it arrived' }
    : v));
}

async function reconcile(auditList, received) {
  const receivedText = received.map((f) => `- ${f.code ? f.code + ' — ' : ''}${f.name}`).join('\n') || '(nothing identified yet)';
  const prompt =
    'You are a California transaction coordinator reconciling a BUYER-side disclosure delivery against this deal\'s ' +
    'required-documents list. Decide, for each required item, whether it has been received.\n\n' +
    'REQUIRED (the deal audit list — focus on disclosure documents; ignore purchase/escrow/closing-only items unless ' +
    'they are clearly disclosure items):\n' + auditList + '\n\n' +
    'RECEIVED SO FAR (accumulated across all emails for this deal):\n' + receivedText + '\n\n' +
    'Rules:\n' +
    '- Use your knowledge of CAR forms to match the list\'s shorthand (TDS, SPQ, SBSA, LA AVID, BA AVID, LPD, WCMD, ' +
    'SFLS, MCA, DIA, NHD, RFR, etc.) to the received forms.\n' +
    '- Every code on the list is a real form; NEVER say a code is not a standard or valid C.A.R. form, and never put ' +
    'such a remark anywhere. Codes this list uses: ' + LIST_CODE_GLOSSARY + '. If you cannot match an item, put it in ' +
    '"still_needed" when it is clearly absent, otherwise in "verify" with the note "could not match this to a received ' +
    'form".\n' +
    '- Conditionals: items marked "if any", "only SFR required", "once completed", "Contingency Release(s)", or that ' +
    'are inherently later/escrow items, are "not_applicable" unless clearly required and absent.\n' +
    '- NHD is a PRESENT/MISSING item, never "verify". If a Natural Hazard Disclosure report (any provider — FANHD, ' +
    'JCP-LGS, Disclosure Source, etc.) is in the package, put the NHD requirement in "present". If it is absent, put it ' +
    'in "still_needed".\n' +
    '- Earthquake / Environmental Hazards booklet RECEIPT is a PRESENCE check, never "verify". If the receipt/' +
    'acknowledgment page for the "Homeowner\'s Guide to Environmental Hazards and Earthquake Safety" booklet is in the ' +
    'package — the standard CAR receipt OR a custom brokerage equivalent (e.g. "Receipt for Links to Booklets", or any ' +
    'page acknowledging receipt of the environmental hazards / earthquake safety / HERS / lead booklets) — put it in ' +
    '"present". The booklet ITSELF does NOT satisfy this; only an actual signed/signable acknowledgment page does, so ' +
    'if only the informational booklet pages were sent, treat the receipt as absent. If absent, put it in ' +
    '"still_needed". Do NOT add a "confirm signed" note for it.\n' +
    '- NHD RECEIPT / acknowledgment is a SEPARATE item from the NHD report and a PRESENCE check, never "verify". ' +
    'When the audit list calls for a signed NHD receipt/acknowledgment (the page where the buyer and/or seller ' +
    'acknowledge receipt of the Natural Hazard Disclosure), it is NOT satisfied by the NHD report itself: receiving ' +
    'the NHD report does not satisfy the NHD Receipt, and vice versa. If a signed/signable NHD acknowledgment/receipt ' +
    'page is in the package, put the NHD Receipt requirement in "present"; if it is absent, put it in "still_needed".\n' +
    '- "verify" is reserved ONLY for genuine per-answer content confirmations where the form is present but a specific ' +
    'answer should be eyeballed (e.g. "SPQ 7E: Yes, pre-1978 build"). Keep verify minimal; do NOT put whole documents ' +
    'or receipts there.\n' +
    '- Do NOT count a form as received just because it is referenced inside another form.\n\n' +
    'Respond with ONLY this JSON (no prose, no fences):\n' +
    '{"overall":"complete|outstanding","present":["..names.."],"still_needed":["..names.."],' +
    '"verify":[{"item":"..","note":".."}],"not_applicable":[{"item":"..","note":".."}],"summary":"one sentence"}';

  // Reconcile reasons item-by-item over the whole audit list before emitting JSON;
  // give thinking + output ample room so it never truncates mid-answer.
  // Name the forms, don't just count them. The count alone cannot distinguish "identify
  // never found the TDS" from "identify found it and reconcile discarded it" — which are
  // opposite bugs with opposite fixes. Netlify logs age out; the usage sheet does not, so
  // this belongs in the Note where it survives.
  const recvCodes = (received || []).map((f) => (f && (f.code || f.name)) || '?').join(', ');
  return parseJson(await callClaude([{ type: 'text', text: prompt }], 16000,
    `reconcile | ${(received || []).length} received form(s): ${recvCodes || '(none)'}`, { effort: 'medium' }));
}

// Render the plain-text comment as HTML.
//
// WHY: the destination renders HTML, where a newline is just whitespace, so ps_comment's line
// breaks collapsed and the whole report arrived as one unreadable wall of text. The workaround
// downstream was a Zapier Code step that split on COMMAS to force line breaks — which then
// shattered every value that legitimately contains one: the property address, "2,836 sqft", and
// every quoted seller explanation. (Same failure as the legacy "Buyer Names (separate)" Split
// Text step that shreds entity names, per CLAUDE.md section 5.)
//
// Emitting real markup fixes the cause. Nothing downstream has to split on anything, so no value
// can ever be shattered for containing a comma.
//
// Escapes &, < and > so a stray angle bracket in a seller's text cannot break the markup. Leaves
// apostrophes and quotes as real characters (never &#39;) — Megan's standing rule for anything
// that lands in a draft.
// Handles both bullet styles: the PS comment uses "•", the chase email uses "- ".
const BULLET = /^[•\-]\s+/;

/**
 * "CHECK BEFORE SENDING", AT THE TOP OF THE DRAFT. Megan, 2026-10-09: she does
 * not read the VERIFY section of the report, so everything routed there was
 * effectively dropped (a past deal SPQ 6G, a past deal SPQ 6A/6B/6K before that
 * fix). The VERIFY items now open the draft itself, in a red box she deletes
 * before sending, so they are in front of her every time and still never reach
 * the agent unless she chooses to keep one. One line per item: the item and the
 * first sentence of why.
 */
function checkBeforeSending(verify, clean = (x) => x) {
  const firstSentence = (t) => {
    const one = String(t || '').trim().split(/(?<=[.!?])\s+(?=[A-Z])/)[0] || '';
    return one.length > 220 ? `${one.slice(0, 217).trim()}...` : one;
  };
  /**
   * EXPLAINED ON THE SELLER'S SHEET IS ONE LINE, NOT TWENTY-TWO. 100 Example Ave
   * (2026-10-09): the box listed every Yes the typed sheet explains, one
   * identical line each, and buried the four that needed a look. They are the
   * good outcome (each was a false "no explanation" before), so they share one
   * line per sheet, after the items that need a decision.
   */
  const sheets = new Map();
  for (const v of (verify || [])) {
    if (!v || v.kind !== 'addendum') continue;
    const key = String(v.sheet || 'a separate explanations sheet').replace(/\s*\([^()]*\)\s*\)?$/, '').trim();
    if (!sheets.has(key)) sheets.set(key, []);
    sheets.get(key).push({ form: v.form, item: v.sub });
  }
  const sheetLines = [...sheets].map(([sheet, items]) => clean(
    `Explained on ${sheet} (spot-check only): ${joinRefs(items)}`));
  // NOT THE SFLS. Its verify line is a square-footage note ("SFLS - Tax: 1,169
  // MLS: 2,154 sqft: SFLS received"), never something to do before sending.
  // Megan, 2026-10-12: "we can take off the SFLS red notes". It stays in the
  // full report.
  const lines = (verify || []).filter((v) => v && v.kind !== 'addendum' && !/^\s*sfls\b|square\s+footage/i.test(String(v.item || '')))
    .map((v) => clean(`${String(v.item || 'Item').trim()}: ${v.short || firstSentence(v.note)}`.replace(/:\s*$/, '')))
    .concat(sheetLines);
  if (!lines.length) return { text: '', html: '' };
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return {
    text: '*** CHECK BEFORE SENDING (delete this section before you send) ***\n'
      + lines.map((l) => `- ${l}`).join('\n') + '\n---------- delete through here ----------\n\n',
    // Plain red paragraphs, not a bordered box: Gmail's composer treats a styled
    // <div> as one block that is hard to select and delete (Megan, 2026-10-09).
    // Ordinary lines select like the rest of the email, top to the end marker.
    html: '<p style="margin:0 0 6px 0;color:#c62828"><strong>CHECK BEFORE SENDING (delete from here to the line below)</strong></p>'
      + '<ul style="margin:0 0 6px 0;padding-left:22px;color:#c62828">'
      + lines.map((l) => `<li style="margin:0 0 4px 0">${esc(l)}</li>`).join('')
      + '</ul><p style="margin:0 0 16px 0;color:#c62828">---------- delete through here ----------</p>\n',
  };
}

function commentToHtml(text) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) { closeList(); continue; }
    if (BULLET.test(line)) {
      if (!inList) { out.push('<ul style="margin:0 0 12px 0;padding-left:22px">'); inList = true; }
      out.push(`<li style="margin:0 0 4px 0">${esc(line.replace(BULLET, ''))}</li>`);
      continue;
    }
    closeList();
    if (isHeading(line)) {
      out.push(`<p style="margin:16px 0 6px 0"><strong>${esc(line)}</strong></p>`);
    } else {
      out.push(`<p style="margin:0 0 8px 0">${esc(line)}</p>`);
    }
  }
  closeList();
  return out.join('\n');
}

// Is this line a section heading? "RESPONSES TO REVISE:", "PREPARED BY US (do not request):".
// Several capitals then a colon, so "Status: outstanding ..." is not one.
const isHeading = (line) => /:$/.test(line) && /^[A-Z][A-Z\s]{2,}/.test(line);

// Same report as Markdown, for Process Street (which renders **bold** and keeps line breaks).
// PS is the better destination than the Gmail draft: it preserves the newlines the HTML body
// collapsed. Bullets stay as literal • characters, which PS already renders correctly.
function commentToMarkdown(text) {
  return String(text || '')
    .split('\n')
    .map((raw) => {
      const line = raw.trim();
      return isHeading(line) ? `**${line}**` : raw;
    })
    .join('\n');
}

function bullets(list, fmt) {
  if (!Array.isArray(list) || !list.length) return '(none)';
  return list.map((x) => `• ${fmt(x)}`).join('\n');
}

async function sendCallback(callbackUrl, payload) {
  if (!callbackUrl) { console.warn('[disclosure-intake] no callback URL configured'); return; }
  try {
    const res = await fetch(callbackUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    console.log(`[disclosure-intake] callback dispatched (status ${res.status})`);
  } catch (err) {
    console.error(`[disclosure-intake] callback failed (non-fatal): ${err.message}`);
  }
}

// ----------------------------------------------------------------------------
// Reconcile the accumulated received set for a deal against its audit list and
// POST the result to the callback. Shared by single-delivery mode and finalize.
// ----------------------------------------------------------------------------
/**
 * " Amy" for "Hi Amy,", from the sender's display name; '' when it is not a
 * person's first name we can trust (an address, an office, empty), so the
 * draft falls back to "Hi," for Megan to finish. Megan, 2026-10-09: her sent
 * A past deal reply opened "Hi Amy,"; the draft opened "Hi,".
 */
function greetName(name) {
  const raw = String(name || '').replace(/["<].*$/, '').trim();
  if (!raw || /@|\d/.test(raw)) return '';
  const first = raw.includes(',') ? raw.split(',')[1].trim().split(/\s+/)[0] : raw.split(/\s+/)[0];
  // Letters in any alphabet: "Edelyn Bi\u00f1as", "Jos\u00e9".
  if (!/^\p{L}[\p{L}'\u2019-]{1,}$/u.test(first || '')) return '';
  // OUR OWN NAME IS NOT THE RECIPIENT. The trigger reads the thread's newest
  // message, and on a past deal that was Megan's own reply, so the draft
  // would have opened "Hi Megan,". Signer + DISCLOSURE_OWN_NAMES (comma list of
  // first names, e.g. "megan,belle") are never greeted.
  // The router's ROSTER is the team (Edelyn, who handles buyer disclosures,
  // labelled a thread whose newest message was hers, 2026-10-09).
  let roster = [];
  try { roster = (require('./lib/routing-config.js').ROSTER || []).map((r) => r && r.name); } catch (e) { roster = []; }
  const own = [process.env.DISCLOSURE_SIGNER_NAME || 'Megan', ...roster, ...(process.env.DISCLOSURE_OWN_NAMES || '').split(',')]
    .map((x) => String(x || '').trim().split(/\s+/)[0].toLowerCase()).filter(Boolean);
  if (own.includes(first.toLowerCase())) return '';
  // A company in the display name ("Truline Disclosures", "ABC Realty") is not
  // a person to greet (2026-10-09: "Hi Truline,").
  if (/\b(realty|real\s+estate|properties|property|group|team|escrow|title|disclosures?|inc|llc|corp|company|homes|services|transactions?|coordinat\w*|office|admin|brokerage|associates|partners)\b\.?/i.test(raw)) return '';
  const OFFICE = /^(the|team|truline|escrow|compass|coldwell|keller|sotheby|christie|redfin|realty|re\/max|remax|office|info|admin|transaction|tc)$/i;
  if (OFFICE.test(first)) return '';
  return ` ${first[0].toUpperCase()}${first.slice(1).toLowerCase()}`;
}

// opts (job pipeline only; the Zap path passes nothing and is unchanged):
//   skipClaim     - the job's lease already guarantees one finish per email, so
//                   the 2-minute claimCallbackSlot hold is not needed.
//   extraPayload  - fields merged into the payload (page accounting).
//   deliver(p)    - replaces the callback POST (shadow mode saves instead).
// Returns the payload.
async function reconcileAndCallback(address, received, auditList, callback, responseFlags = [], keyAnswers = {}, threadId = '', droppedDocs = [], reviewIncomplete = false, senderName = '', opts = {}) {
  // One email, one draft. Before spending anything, hold briefly and see whether
  // another source on this same email is going to call back with more than we
  // have. See claimCallbackSlot.
  if (!opts.skipClaim && !await claimCallbackSlot(threadId, address)) return null;

  // What belongs to THIS sale, and what came from an earlier one. currentForms is
  // what reconcile and every deterministic rule below consume: a prior sale's ESD
  // must not put this deal on the exempt path, and a prior sale's TDS must not
  // count as this seller's. See the historical-documents section.
  // opts.now: the day a stored test case ran (tests/run.js), so a signature does not age into "prior sale" later.
  const { current: currentForms, historical, aging, dealTokens, leases } = partitionByVintage(received, opts.now || Date.now(), opts.sellerNames);
  if (leases.length) console.log(`[disclosure-intake] ${address}: ${leases.length} tenant lease document(s) set aside (not this sale's disclosures): ${leases.map(vintageLabel).join('; ')}`);
  if (historical.length) {
    console.warn(`[disclosure-intake] ${address}: ${historical.length} form(s) read as a PRIOR TRANSACTION `
      + `and quarantined (not counted, not shown to the rules); this deal's seller reads as `
      + `[${[...(dealTokens || [])].join(' ') || 'unknown'}]: `
      + historical.map((f) => `${vintageLabel(f)} (${(f.vintage && f.vintage.reason) === 'party' ? 'different party' : 'too old'})`).join('; '));
  }

  let listText = (auditList && String(auditList).trim()) || '';
  /*
    WHICH LIST LEADS: KEEVA, ON EVERY DEAL IT KNOWS (Megan, 2026-12-14,
    replacing her 2026-12-02 rule that kept the audit-list sheet for Process
    Street deals). A sale type corrected in Keeva after escrow opened (a trust
    sale that turned out to be an REO) left the Process Street compliance Doc
    asking for the TDS, SPQ and Trust Advisory while Keeva's list asked for the
    ESD and REO Advisory. Keeva's open disclosure rows lead (Complete and N/A
    left out); the sheet / Process Street Doc only when Keeva has no answer.
  */
  let keeva;
  if (!listText && typeof opts.auditListFallback === 'function') {
    keeva = await opts.auditListFallback(address).catch((err) => { console.warn(`[disclosure-intake] Keeva checklist unavailable for ${address}: ${err.message}`); return null; });
  }
  const keevaText = (k) => (k.list ? k.list : 'Nothing outstanding: every disclosure row is already Complete or N/A in Keeva.');
  if (!listText && keeva) {
    listText = keevaText(keeva);
    console.log(`[disclosure-intake] ${address}: using Keeva's compliance list (${keeva.keevaOnly ? 'Keeva-only deal' : 'Process Street deal'}, ${keeva.list ? keeva.list.split('\n').length : 0} open disclosure items)`);
  }
  // opts.fetchSheetList and opts.onAuditList: tests/run.js only (which list was used).
  if (!listText) listText = await (opts.fetchSheetList || fetchAuditListByAddress)(address);
  if (listText && typeof opts.onAuditList === 'function') opts.onAuditList(listText);
  if (!listText) throw new Error(`No audit list for "${address}" — pass auditList in the body, or add a matching row to the AUDIT_LIST_CSV_URL sheet.`);
  // Tests (tests/run.js) pass the stored reconcile answer instead of asking the model again.
  const result = opts.reconciled ? JSON.parse(JSON.stringify(opts.reconciled)) : await reconcile(listText, currentForms);

  // Exempt-seller path: an ESD retires the TDS/SPQ (and the FHDS + Residential
  // Earthquake Hazards Report) and makes the WHSD required. Deterministic backstop
  // so it always fires when an ESD is in hand, regardless of the original list.
  // Any AVID that arrives satisfies LA AVID. Runs before the exempt-seller rules
  // so both see a consistent still_needed list.
  const avidInfo = applyAvidRule(result, currentForms);
  if (avidInfo.applied) {
    console.log(`[disclosure-intake] LA AVID satisfied by a received AVID: ${avidInfo.satisfied.join(', ')}`
      + `${avidInfo.note ? ` (verify added: ${avidInfo.note})` : ''}`);
  }

  const sectionIIIInfo = applyTdsSectionIIIRule(result, keyAnswers);
  if (sectionIIIInfo.applied) console.log(`[disclosure-intake] LA AVID not requested: TDS Section III reads "${sectionIIIInfo.box}" (${sectionIIIInfo.retired.join(', ')})`);

  const nhdInfo = applyNhdStatementRule(result, currentForms);
  if (nhdInfo.applied && nhdInfo.unsigned) console.log(`[disclosure-intake] NHD statement requested: the only NHD signature page has no seller signature (${nhdInfo.requested.join(', ')})`);
  else if (nhdInfo.applied) console.log(`[disclosure-intake] NHD statement satisfied by the received NHD signature page: ${nhdInfo.satisfied.join(', ')}`);

  const eqInfo = applyEarthquakeReportRule(result, currentForms);
  if (eqInfo.applied) {
    console.log('[disclosure-intake] earthquake report satisfied by the received Residential '
      + `Earthquake Risk/Hazards Disclosure: ${eqInfo.satisfied.join(', ')}`);
  }

  const exemptInfo = applyExemptSellerRules(result, currentForms);
  if (exemptInfo.exempt) {
    console.log(`[disclosure-intake] exempt seller (ESD present): retired ${(exemptInfo.removed || []).join(', ') || '(nothing on list)'}; WHSD ${exemptInfo.whsdReceived ? 'received' : 'requested'}`);
  }

  // Cross-check the seller's answers against our own records (Year Built, HOA from
  // the master sheet) — facts the disclosure package may not contain. Adds flags the
  // package-only check can't catch (e.g. SPQ 7E when the build year isn't in the pack).
  const ctx = { ...(opts.dealContext || await fetchDealContext(address)) };
  // Keeva knows the year built and the fire zone on a Keeva-only deal (its "not high fire" cannot be told from "unknown", so only its yes is used).
  const kctx = (keeva && keeva.context) || {};
  if (ctx.yearBuilt == null && Number(kctx.yearBuilt) > 0) ctx.yearBuilt = Number(kctx.yearBuilt);
  if (ctx.highFireHazard == null && kctx.highFireHazard === true) ctx.highFireHazard = true;
  if (kctx.localFireZone === 'IN' || kctx.localFireZone === 'OUT') ctx.localFireZone = kctx.localFireZone;
  const ka = keyAnswers || {};
  // Tolerant parse: the model may answer "Yes" / "marked yes" / "y" etc., not exactly "yes".
  const norm7e = String(ka.spq_7e || '').toLowerCase();
  const sev = (/\bna\b|not\s*applicable/.test(norm7e)) ? '' : ((/\byes\b/.test(norm7e) || norm7e === 'y') ? 'yes' : ((/\bno\b/.test(norm7e) || norm7e === 'n') ? 'no' : ''));
  const hoaNo = /\byes\b/.test(String(ka.hoa_any_no || '').toLowerCase());
  // Same tolerant parse as 7E, for the brush/vegetation clearance answer.
  const normFire = String(ka.fire_clearance || '').toLowerCase();
  const fireSev = (/\bna\b|not\s*applicable/.test(normFire)) ? '' : ((/\byes\b/.test(normFire) || normFire === 'y') ? 'yes' : ((/\bno\b/.test(normFire) || normFire === 'n') ? 'no' : (/blank/.test(normFire) ? 'blank' : '')));
  const ctxFireItem = String(ka.fire_clearance_item || '').trim() || '17G';
  // Condo exemption for the brush/vegetation clearance rule, used by the context
  // check below AND by the compliance-list VERIFY reading further down, so both
  // routes to "17G should be Yes" agree. See lib/property-type.js.
  const brushExempt = isBrushClearanceExempt({ address });
  // Agent-facing wording for the brush-clearance item, Megan's phrasing (2026-09-02).
  //
  // Deliberately a QUESTION, not an assertion. 17G has legitimate exceptions, a condo
  // owns no ground, so telling the listing side "this should be Yes" overstates what
  // we know. Asking them to confirm is both more accurate and easier to action.
  //
  // It also replaces a genuinely broken line. The generic template concatenated the
  // compliance-list item text with "marked No, but ...", which rendered as the run-on
  // "SPQ 17G: Yes, high fire brush clearance SPQ present; confirm 17G: marked No, but
  // the property is in a high fire hazard area, so it should be Yes."
  //
  // Megan's wording (100 Example Ave, 2026-10-26): ONE question, no "Please..."
  // second sentence. reasonOf() cuts everything from ". Please" on, which
  // left the line as "SPQ 17G: The property is marked as a high fire hazard
  // area," and nothing else. And it asks the seller to CONFIRM, not to change
  // the answer: "in my experience orange county does not have annual brush
  // clearance". It ends in "?", so the renderer adds no full stop.
  const BRUSH_ASK = 'The property is marked as a high fire hazard area, can you please confirm the seller '
    + 'is not required to complete annual brush clearance?';
  const debugContext = `yearBuilt=${ctx.yearBuilt} hasHoa=${ctx.hasHoa} highFireHazard=${ctx.highFireHazard} brushExempt=${brushExempt} spq_7e=${ka.spq_7e}(->${sev || 'na'}) hoa_any_no=${ka.hoa_any_no} fire_clearance=${ka.fire_clearance || 'na'}(->${fireSev || 'na'})(${ka.fire_clearance_item || '?'}) fhds=${ka.fhds || 'na'}`;
  console.log(`[disclosure-intake] context check ${address}: ${debugContext}`);
  const ctxFlags = [];
  const ctxVerify = [];
  const hasFlag = (re) => (Array.isArray(responseFlags) ? responseFlags : []).some((f) => re.test(`${f.form || ''} ${f.item || ''} ${f.reason || ''}`));
  /*
  A YEAR BUILT OF THIS YEAR OR LATER IS NOT TRUSTED (
    2026-11-05: the deal said 2026, the seller had filled out the earthquake
    risk statement for an older home, and the email told them to change SPQ 7E
    to No). A typo of the current year reads as brand new, so it is a question
    for the team, never a correction sent to the seller.
  */
  if (ctx.yearBuilt && ctx.yearBuilt >= new Date(opts.now || Date.now()).getFullYear() && sev === 'yes' && !hasFlag(/7e/i)) {
  // keep: a question for a person, never read off as "marked Yes as expected" by the loop below (100 Example Ave; tests/deals).
    ctxVerify.push({ keep: true, item: 'SPQ 7E', note: `answered Yes (built before 1978), but the deal says year built ${ctx.yearBuilt}. Check the year built on the deal before asking the seller to change it` });
  } else if (ctx.yearBuilt && sev && !hasFlag(/7e/i)) {
    if (ctx.yearBuilt >= 1978 && sev === 'yes') {
      ctxFlags.push({ form: 'SPQ', item: '7E', issue: 'answer_contradicts_package', discrepancy_type: 'incorrect', marked: 'Yes', should_be: 'No', reason: `the property was built in ${ctx.yearBuilt}` });
    } else if (ctx.yearBuilt < 1978 && sev === 'no') {
      ctxFlags.push({ form: 'SPQ', item: '7E', issue: 'answer_contradicts_package', discrepancy_type: 'incorrect', marked: 'No', should_be: 'Yes', reason: `the property was built in ${ctx.yearBuilt}` });
    }
  }
  if (ctx.hasHoa === true && hoaNo && !hasFlag(/hoa|common\s*interest|c1[234]|6g|section\s*14/i)) {
    ctxFlags.push({ form: 'SPQ', item: '14', issue: 'answer_contradicts_package', discrepancy_type: 'incorrect', marked: 'No', should_be: 'Yes', reason: 'the property is in an HOA' });
  }
  // Brush / vegetation clearance (17F on the 12/24 SPQ, 17G on 6/26). Annual clearance
  // is a standard obligation in a high or very high fire hazard severity zone, so a No
  // or a blank contradicts the zone. Checked here rather than only through the
  // compliance list so it fires even when that list has no brush line.
  //
  // A condominium is exempt: the unit owner owns no ground and the association
  // manages the common-area vegetation, so "No" is correct however severe the
  // zone. Only the address is available here (the deal context has no property
  // type), and a unit designator is a sound proxy. See lib/property-type.js.
  if (brushExempt && ctx.highFireHazard === true && fireSev && fireSev !== 'yes') {
    console.log(`[disclosure-intake] 17G/brush check SUPPRESSED for ${address}: unit-numbered `
      + `address, so clearance belongs to the association and "${fireSev}" is not a contradiction`);
  }
  if (!brushExempt && ctx.highFireHazard === true && fireSev && fireSev !== 'yes'
      && !hasFlag(/brush|defensible|vegetation|fire\s*hazard|wildfire|17\s*[fg]\b/i)) {
    // issue is verify_mismatch so this renders as "<ref>: <reason>." and carries
    // BRUSH_ASK verbatim. marked/should_be stay on the object for any downstream
    // consumer that reads them.
    ctxFlags.push({ form: 'SPQ', item: ctxFireItem, issue: 'verify_mismatch', discrepancy_type: 'incorrect', marked: fireSev === 'blank' ? 'blank' : 'No', should_be: 'Yes', reason: BRUSH_ASK });
  }
  if (ctxFlags.length) responseFlags = (Array.isArray(responseFlags) ? responseFlags : []).concat(ctxFlags);

  // SFLS carries reference sqft in the audit list (e.g. "SFLS - Tax: 2,230 MLS: 2,854 sqft").
  // Many brokerages don't require the SFLS form; we just want confirmation. Strip the sqft
  // and, when it's still outstanding, turn it into a clear ask to the listing side.
  const fmtSfls = (name, stillNeeded) => {
    if (/^\s*sfls\b/i.test(String(name || ''))) {
      return stillNeeded
        ? 'SFLS - If your brokerage does not require this form, please email us confirming this'
        : 'SFLS';
    }
    return name;
  };

  const presentRaw = (Array.isArray(result.present) ? result.present : []).map((n) => fmtSfls(n, false));

  // Reconcile matched the affiliate disclosure that ARRIVED against our own compliance-list item,
  // so RECEIVED read "Brokerage Affiliate Disclosures (Anvil Real Estate)" for a document that came
  // from the OTHER side's brokerage. Decouple them: what arrived is the cooperating broker's, and
  // our own item goes back to PREPARED BY US (see affiliateClaimed below).
  const affiliateClaimed = presentRaw.filter(isBrokerageAffiliate);
  const present = presentRaw.filter((x) => !isBrokerageAffiliate(x));
  if (affiliateClaimed.length) {
    present.push(COOPERATING_BROKER_LABEL);
    console.log(`[disclosure-intake] received affiliate disclosure(s) relabelled as `
      + `"${COOPERATING_BROKER_LABEL}" (they are the listing side's, not ours): ${affiliateClaimed.join(', ')}`);
  }

  let verify = rewriteCodeRemarks(Array.isArray(result.verify) ? result.verify : []);
  verify.push(...ctxVerify);
  const na = Array.isArray(result.not_applicable) ? result.not_applicable : [];

  // Resolve the compliance list's "Confirm X marked YES" items ourselves from the
  // answers we read during identify, instead of handing them back for a human to
  // eyeball. Each entry maps a verify item (by text) to the mark we read; the expected
  // answer is parsed from the item text (defaults to Yes). When the mark matches we
  // note it as checked; when it doesn't we raise a revision request. Items we cannot
  // read (no SPQ, no FHDS, etc.) stay under VERIFY. The fire-clearance question's
  // letter moves by SPQ revision (17F on 12/24, 17G on 6/26); identify located it by
  // description and returned whatever letter the form printed.
  const fireItem = String(ka.fire_clearance_item || '').trim() || 'brush/vegetation clearance';
  const yesno = (v) => {
    const s = String(v || '').toLowerCase();
    if (/\bna\b|not\s*applicable/.test(s)) return 'na';
    if (/yes|^y$/.test(s)) return 'yes';
    if (/\bno\b|^n$/.test(s)) return 'no';
    if (/blank/.test(s)) return 'blank';
    return '';
  };
  // hoa_any_no is "yes" when ANY HOA question is No/blank, so the HOA reading (are they
  // all Yes?) is its inverse.
  const hoaReading = ka.hoa_any_no === 'no' ? 'yes' : (ka.hoa_any_no === 'yes' ? 'no' : 'na');
  const VERIFY_READINGS = [
    { re: /hoa|common\s*interest|\bc\s*,?\s*1[234]\b|\b6g\b|section\s*14/i, mark: hoaReading, requiresForm: RX_SPQ, refDefault: 'HOA disclosures', reasonBad: 'the property is in an HOA / common interest development, so it should be Yes' },
    // askForm/askItem/askReason override the generic "marked X, but <reasonBad>"
    // wording, which read as a run-on once the compliance-list item text was
    // concatenated onto it. reasonBad is kept for reference only.
    { re: /brush|defensible|vegetation|fire\s*hazard|wildfire|17\s*[fg]\b/i, mark: yesno(ka.fire_clearance), requiresForm: RX_SPQ, refDefault: `SPQ ${fireItem}`, reasonBad: 'the property is in a high fire hazard area, so it should be Yes', condoExempt: true, askForm: 'SPQ', askItem: ctxFireItem, askReason: BRUSH_ASK },
    // Wording stays year-neutral on purpose: Section 2B/2C is only owed by a
    // pre-2010 home, so naming "Section 2" here would chase sellers of newer
    // homes for boxes their own form tells them to leave blank. identify()
    // already applies the year rule when it sets ka.fhds.
    { re: /\bfhds\b|fire\s*hardening/i, mark: yesno(ka.fhds), requiresForm: RX_FHDS, refDefault: 'FHDS', reasonBad: 'it is not completed as required for this property; please complete the sections that apply and send the completed FHDS' },
    { re: /\b7e\b|pre[-\s]*1978|lead[-\s]*based\s*paint/i, mark: yesno(ka.spq_7e), requiresForm: RX_SPQ, refDefault: 'SPQ 7E', reasonBad: 'the property was built before 1978, so it should be Yes' },
  ];
  // ----------------------------------------------------------------------------
  // A FORM THAT NEVER ARRIVED IS A REQUEST, NOT A VERIFICATION.
  //
  // A past deal E, 2026-09-17. The compliance list's only FHDS line is
  // phrased as an instruction to check something: "FHDS w. Boxes Checked in Sec 2
  // and YES Checked in Sec 3". Reconcile filed it under verify, the FHDS reading
  // came back "na" because there was no FHDS in the package to read, and the
  // branch below kept it under VERIFY - which is deliberately excluded from the
  // chase email. So a required disclosure that was never sent was never asked for,
  // and nothing anywhere said so.
  //
  // THE RULE ALREADY EXISTS IN THE RECONCILE PROMPT: verify is "reserved ONLY for
  // genuine per-answer content confirmations WHERE THE FORM IS PRESENT". The model
  // simply did not apply it to a line that reads like an instruction. Per this
  // file's own history, the answer to that is not more prompt text - it is a
  // deterministic guarantee that does not need the model's cooperation.
  //
  // "na" means two different things and they must not share a branch: the form is
  // here and the answer could not be read (VERIFY is right, a human should look),
  // or the form is not here at all (a request). Only the received set can tell
  // them apart.
  //
  // WHY IT IS NOT A BLANKET PROMOTION. Suppressed when the item NAMES a form that
  // is already being requested in its own right: the list carries both "SPQ" and
  // "SPQ 7E: Yes, property built prior to 1978", and a missing SPQ should produce
  // one line asking for the SPQ, not four. An item that does NOT name the form it
  // depends on ("HOA disclosures", resolved from SPQ section 14) is promoted, since
  // the SPQ request does not cover it.
  //
  // And never on the exempt path, where the FHDS and the seller's earthquake report
  // are not owed at all - promoting one there would chase the listing side for a
  // form this deal does not need. That is the same rule applyExemptSellerRules
  // applies to still_needed; this is the verify-side half of it.
  // ----------------------------------------------------------------------------
  const promotedToRequest = [];

  const confirmedReadings = [];
  const verifyKept = [];
  for (const v of verify) {
    if (v && v.keep) { verifyKept.push(v); continue; }
    const hay = `${v.item || ''} ${v.note || ''}`;
    const r = VERIFY_READINGS.find((x) => x.re.test(hay));

    const label = String(v.item || '').trim() || (r && r.refDefault) || 'this item';
    const disposition = verifyItemDisposition({
      label,
      requiresForm: r && r.requiresForm,
      formPresent: r && r.requiresForm ? receivedHas(currentForms, r.requiresForm) : true,
      stillNeeded: result.still_needed,
      exempt: exemptInfo.exempt,
    });
    if (disposition === 'not-applicable') {
      na.push({ item: label, note: 'Seller is exempt, not required (ESD received in lieu of TDS/SPQ)' });
      console.log(`[disclosure-intake] "${label}" not required on the exempt path, moved to NOT APPLICABLE`);
      continue;
    }
    if (disposition === 'covered') {
      console.log(`[disclosure-intake] "${label}" dropped from VERIFY: the form it names is already being requested`);
      continue;
    }
    if (disposition === 'request') {
      result.still_needed = (result.still_needed || []).concat([label]);
      promotedToRequest.push(label);
      continue;
    }

    if (!r || r.mark === '' || r.mark === 'na') { verifyKept.push(v); continue; }
    if (hasFlag(r.re)) continue; // already resolved via the sheet-based context check above
    // The compliance list still carries "SPQ 17G: Yes, high fire brush clearance"
    // for a condo, because the list generator decides that from the fire zone
    // alone. Do not chase a revision off it. It is also not a clean confirm, so
    // it goes to VERIFY, the section a human already reads, rather than being
    // silently dropped. Same destination the addendum case uses below.
    if (r.condoExempt && brushExempt) {
      const why = 'unit-numbered address, so brush clearance is the association\'s rather than the '
        + 'seller\'s; confirm rather than requiring Yes';
      verifyKept.push({ item: v.item, note: v.note ? `${v.note}; ${why}` : why });
      console.log(`[disclosure-intake] verify reading for "${v.item || v.note}" routed to VERIFY `
        + `(condo brush exemption), not chased as a revision`);
      continue;
    }
    const expected = /marked\s*no\b|=\s*no\b/i.test(hay) ? 'no' : 'yes';
    // Reference the item the way the compliance list named it (e.g. "TDS C,12,13,14").
    const ref = `${v.item ? v.item + ' ' : ''}${String(v.note || '').replace(/^\s*confirm\s+/i, '').replace(/\s*marked\s+(yes|no)\b.*$/i, '').trim()}`.trim() || r.refDefault;
    if (r.mark === expected) {
      confirmedReadings.push(`${ref}: marked ${expected === 'yes' ? 'Yes' : 'No'} as expected`);
    } else if (r.askReason) {
      // Bespoke wording. Uses a clean locator (e.g. "SPQ 17G") instead of the
      // compliance-list item text, so the line does not run on.
      responseFlags = (Array.isArray(responseFlags) ? responseFlags : []).concat([
        { form: r.askForm || '', item: r.askItem || '', issue: 'verify_mismatch', reason: r.askReason },
      ]);
    } else {
      const markWord = r.mark === 'no' ? 'No' : (r.mark === 'blank' ? 'left blank' : r.mark);
      const reason = /not\s*completed|send the completed/i.test(r.reasonBad) ? r.reasonBad : `marked ${markWord}, but ${r.reasonBad}`;
      responseFlags = (Array.isArray(responseFlags) ? responseFlags : []).concat([{ form: '', item: ref, issue: 'verify_mismatch', reason }]);
    }
  }
  verify = verifyKept;

  if (promotedToRequest.length) {
    console.log(`[disclosure-intake] ${address}: ${promotedToRequest.length} VERIFY item(s) moved to REQUEST `
      + `because the form they check is not in the package: ${promotedToRequest.join('; ')}`);
  }

  // Counted, but old enough to ask about. A listing that sat, or a long escrow,
  // legitimately produces disclosures signed months before the offer, so this is a
  // question for a person and never a reason to drop the form. See the
  // historical-documents section for the bands.
  // This seller's own forms from over a year ago: one line per signing, not one per form.
  for (const g of groupBySigning(aging.filter((f) => f.vintage.reason === 'same-seller'))) {
    verify.push({
      item: g.codes,
      // One sentence: the red box drops a trailing "Confirm ..." sentence, and here that IS the ask.
      note: `counted as received, but signed ${g.signed}, over ${HISTORICAL_AFTER_MONTHS} months ago, by this deal's seller: confirm they are still accurate or ask for an update`,
    });
  }
  for (const f of aging) {
    if (f.vintage.reason === 'same-seller') continue;
    verify.push({
      item: [f.code, f.name].filter(Boolean).join(' ') || 'received form',
      note: f.vintage.reason === 'party'
        // Current date, but a seller name with nothing in common with this deal's.
        // Usually a signer read off the wrong line, so it is a question, not a verdict.
        ? `names "${f.seller}" as seller, which matches nobody else on this file, but it is `
          + `dated ${f.vintage.signed}. Confirm whose form this is before relying on it`
        : `signed ${f.vintage.signed}, about ${Math.round(f.vintage.months)} months ago`
          + `${f.seller ? ` by ${f.seller}` : ''}. Confirm it belongs to THIS sale and not an earlier `
          + 'one before relying on it',
    });
  }
  if (aging.length) {
    console.log(`[disclosure-intake] ${address}: ${aging.length} form(s) signed ${QUERY_VINTAGE_AFTER_MONTHS}`
      + `-${HISTORICAL_AFTER_MONTHS} months ago, counted with a VERIFY line: `
      + aging.map((f) => vintageLabel(f)).join('; '));
  }

  // An explanation the seller DID write, but on a separate addendum sheet and at the ITEM level
  // (one paragraph for SPQ 7) when the form asks per SUB-item (7A / 7B / 7C).
  //
  // Two things are both wrong here. Auto-accepting it is wrong: one summary must never satisfy a
  // whole section on a document a buyer signs. But telling the seller "no explanation is
  // provided" is ALSO wrong, and worse in practice: they DID provide one and they signed it, so
  // we would be chasing them for work already done, and they would reply with the sheet.
  //
  // So it is neither a revise nor a confirm. It leaves the flag list entirely, which keeps it out
  // of the chase email and out of followupCount, and becomes a VERIFY line, the section a human
  // already reads. The pipeline never decides whether that paragraph covers the sub-item. A
  // person does. That is the whole point.
  /**
   * ONE ITEM, ONE VERDICT. When one review pass found a sub-item's explanation
   * on the seller's sheet and the other did not, the union kept both, and the
   * same TDS C1 showed as "explained" and "not explained" side by side. A validated sheet explanation wins over a "no explanation"
   * reading of the same item that not every pass made.
   */
  /*
    THE FHDS, DECIDED FROM ITS BOXES (Megan, 2026-12-03, with the form and the
    Decision Tree; lib/fhds-rules). When the review reported the FHDS boxes as
    plain facts, every FHDS ask comes from them, and the review's own FHDS notes
    (section completeness, an explanation for a Yes) are set aside.
  */
  if (ka.fhds_boxes && typeof ka.fhds_boxes === 'object') {
    const fhdsRules = require('./lib/fhds-rules');
    const d = fhdsRules.fhdsDecisions(ka.fhds_boxes, {
      tds: currentForms.some((x) => /^(TDS|MHTDS)$/i.test(String((x && x.code) || '').trim())),
      yearBuilt: ctx.yearBuilt,
      highFire: ctx.highFireHazard === true ? true : ctx.highFireHazard === false ? false : null,
      localZone: ctx.localFireZone || null,
      // A compliance document or inspection report, never the FHDS or its Decision Tree themselves (their titles say "Defensible Space").
      complianceDoc: currentForms.some((x) => !/^(FHDS|DSDT)$/i.test(String((x && x.code) || '').trim())
        && !/fire\s+hardening|decision\s+tree/i.test(String((x && x.name) || ''))
        && /defensible\s+space|vegetation\s+management|fire\s+(?:clearance|compliance|inspection)|cal\s*fire|compliance\s+(?:certificate|documentation|report)/i.test(`${(x && x.code) || ''} ${(x && x.name) || ''}`)),
    });
    const before = (Array.isArray(responseFlags) ? responseFlags : []).filter(fhdsRules.isFhdsFlag).length;
    responseFlags = (Array.isArray(responseFlags) ? responseFlags : []).filter((x) => !fhdsRules.isFhdsFlag(x)).concat(d.asks);
    for (const g of d.glance) verify.push({ item: g.item, note: `${g.why}.`, short: g.why });
    if (d.stillNeeded.length) result.still_needed = (result.still_needed || []).concat(d.stillNeeded);
    console.log(`[disclosure-intake] FHDS from its boxes: ${d.asks.length} ask(s), ${d.glance.length} glance, ${d.stillNeeded.length} document(s); ${before} review note(s) set aside`);
  }
  /*
    THE SPQ'S DECEMBER 2026 REPRINT (Megan, 2026-12-17; lib/form-printing): an older printing is
    accepted unless 14B is Yes, where the current SPQ is asked for in her words. A team note until
    the first of the month after the reprint.
  */
  {
    const p = require('./lib/form-printing').spqPrintingDecision(ka, opts.now || new Date());
    if (p.asks.length) responseFlags = (Array.isArray(responseFlags) ? responseFlags : []).concat(p.asks);
    for (const g of p.glance) verify.push({ item: g.item, note: `${g.why}.`, short: g.why });
    if (p.asks.length || p.glance.length) console.log(`[disclosure-intake] SPQ printing ${ka.spq_printing}, 14B ${ka.spq_14b}: ${p.asks.length} ask, ${p.glance.length} glance`);
  }
  const explainedOnSheet = new Set((Array.isArray(responseFlags) ? responseFlags : [])
    .filter((f) => f && f.issue === 'explanation_on_addendum')
    .map((f) => `${String(f.form || '').toUpperCase()}|${String(f.item || '').toUpperCase()}`));
  const presentCodes = new Set(currentForms.map((f) => String((f && f.code) || '').trim().toUpperCase()).filter(Boolean));
  const allFlags = (Array.isArray(responseFlags) ? responseFlags : []).filter((f) => !(f
    && f.issue === 'yes_no_explanation'
    && explainedOnSheet.has(`${String(f.form || '').toUpperCase()}|${String(f.item || '').toUpperCase()}`)
    && !(readsAgree(f))))
    .filter((f) => {
      const code = claimsPresentFormMissing(f, presentCodes);
      if (code) console.log(`[disclosure-intake] ${address}: dropped "${f.form} ${f.item}": it says no ${code} is included, but the package has one`);
      return !code;
    })
    .filter((f) => {
      const off = offItsSubject(f);
      if (off) console.log(`[disclosure-intake] ${address}: dropped "${f.form} ${f.item}": its reason is not about what that item asks (${String(f.reason || '').slice(0, 120)})`);
      return !off;
    })
    .map(keptToItsSubject);
  // A flag claiming a cited attachment is absent is a claim the review cannot
  // support (see citesAnUnseenAttachment). Retag before the filtering below so it
  // takes the VERIFY route instead of the chase email.
  const unseenAttachment = [];
  for (const f of allFlags) {
    if (!f) continue;
    // Already tagged upstream by validateAddendumFlags (it saw zero addendum entries).
    // MUST be collected here too: the filter below removes this issue from `flags`, so
    // a tagged flag that was not also pushed to verify would vanish silently.
    if (f.issue === 'cited_attachment_unseen') { unseenAttachment.push(f); continue; }
    if (f.issue === 'explanation_on_addendum' || f.issue === 'duplicate_form_copy') continue;
    if (!citesAnUnseenAttachment(f)) continue;
    f.issue = 'cited_attachment_unseen';
    unseenAttachment.push(f);
  }

  // FHDS 3B(1) and 3C(1) HAVE NO CHECKBOX: they are what applies when no other
  // box in 3B / 3C is checked. "No 3C option selected" therefore describes a
  // valid form (on one deal: 3A "is NOT", nothing else checked = 3C(1), the
  // correct pairing). The review does not know that, and telling it would mean
  // more prompt text, which has displaced a real rule before. So: VERIFY.
  /*
  ONE QUESTION, ONE LINE (2026-12-02: "TDS II A" and "TDS
    II A Not in operating condition", the same Yes asked twice; Edelyn: "Not
    sure which part was marked Yes"). A flag whose item is the start of a
    longer item's, same form and issue, is that one: the longer is kept.
  */
  {
    const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ')
    for (let i = allFlags.length - 1; i >= 0; i--) {
      const f = allFlags[i]
      if (!f || !f.item) continue
      const longer = allFlags.some((g) => g && g !== f && norm(g.form) === norm(f.form) && g.issue === f.issue
        && norm(g.item).length > norm(f.item).length && norm(g.item).startsWith(`${norm(f.item)} `))
      if (longer) allFlags.splice(i, 1)
    }
  }
  const hasAddendum = presentCodes.has('TOA') || presentCodes.has('ADM') || presentCodes.has('APD');
  // A "no explanation" from one read for a question the other read MATCHED on an addendum is dropped before any routing: the match is what a person checks (tests/deals/100 Example Ave-possible-match).
  const quoteKey = (f) => `${String(f.form || '').trim().toUpperCase()}|${String(f.item || '').trim().toUpperCase()}`;
  const matched = new Set(allFlags.filter((f) => f && f.issue === 'explanation_possible_match').map(quoteKey));
  for (const f of allFlags) {
    if (f && f.issue === 'yes_no_explanation' && matched.has(quoteKey(f))) { f.original_issue = f.issue; f.issue = 'addendum_possible_match_dup'; }
  }
  const { fhdsDefault, scanUnconfirmed } = routeUnconfirmedFlags(allFlags, { hasAddendum });
  /*
  ADDENDA READ BY MEANING (Megan, 2026-12-02, after a past deal; review rule
    b2a). A Yes the review matched to an addendum sentence is a POSSIBLE match:
    it goes to "Needs a human glance" with the sentence word for word, never to
    the agent and never as settled. A "no explanation" for the same question
    from the other read is dropped, the match is what a person checks.
  */
  /*
    SHORT ADDENDUM NAME in the red glance lines (Megan, 2026-12-11): a long
    all-caps title repeated on every line is noise. Any addendum shows as
    "Addendum", keeping its number ("Addendum 1"); the saved note keeps the
    full title.
  */
  const shortDocName = (name) => {
    const s = String(name || '').trim();
    if (!/addend/i.test(s) || /^the addendum$/i.test(s)) return s;
    const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
    const m = s.match(/\b(?:addendum|adm|no\.?|number|#)\s*#?\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i);
    const num = m ? (words[m[1].toLowerCase()] || m[1]) : '';
    const base = /text\s+overflow/i.test(s) ? 'Text Overflow Addendum' : 'Addendum';
    return num ? `${base} ${num}` : base;
  };
  const possible = allFlags.filter((f) => f && f.issue === 'explanation_possible_match');
  const seenMatch = new Set();
  for (const f of possible) {
    if (seenMatch.has(quoteKey(f))) continue;
    seenMatch.add(quoteKey(f));
    const doc = shortDocName(f.document) || 'The addendum';
    const fullDoc = String(f.document || '').trim() || 'the addendum';
    const quote = String(f.quote || '').trim().replace(/^["'\u2018\u201c]+|["'\u2019\u201d]+$/g, '');
    verify.push({
      item: [f.form, f.item].filter(Boolean).join(' ') || 'this item',
      // A lead-in quoted alone (ends at a colon) is not shown as the match: the list under it is what to read (Megan, 2026-12-02, a past deal 7A).
      short: !quote ? `${doc} may explain it. Confirm it covers this.`
        : /:\s*$/.test(quote) ? `${doc} has a list that may cover this ("${quote.replace(/:\s*$/, '')}"). Read the items under it and confirm it covers this.`
          : `${doc} says '${quote}'${/[.!?]$/.test(quote) ? '' : '.'} Confirm it covers this.`,
      note: `a possible match on ${fullDoc}, NOT settled and NOT put in the email. Confirm it covers this Yes before sending; `
        + 'if it does not, ask the seller for an explanation.' + (quote ? ` It says: "${quote}"` : ''),
    });
  }
  /*
    A REVIEW FROM BEFORE ADDENDA WERE READ BY MEANING (stored reviews, no
    review_version): it never offered possible matches, so with an addendum in
    the package each "Yes, no explanation" is a glance, never a chase (Edelyn,
    A past deal, 2026-12-02: "Explanations provided in ADM1"). A current review
    only says "no explanation" after finding no plausible sentence, so its
    flag is a seller question.
  */
  if (hasAddendum || allFlags.some((f) => f && f.addendum_unseen)) {
    const packageAddendum = (currentForms.find((f) => /^(ADM|TOA|APD)$/i.test(String((f && f.code) || ''))) || {}).name || 'the addendum';
    for (const f of allFlags) {
    // TDS and SPQ only: the addenda explain those forms' answers. SOLAR 3H stays a seller question (Megan, 2026-12-02; tests/deals/231-s-orchard).
      if (!f || f.issue !== 'yes_no_explanation' || (Number(f.review_version) >= 2 && !f.addendum_unseen) || !/^(TDS|SPQ)$/i.test(String(f.form || '').trim())) continue;
      const addendumName = f.addendum_unseen || packageAddendum;
      f.original_issue = f.issue;
      f.issue = 'addendum_unconfirmed';
      verify.push({
        item: [f.form, f.item].filter(Boolean).join(' ') || 'this item',
        short: `check ${shortDocName(addendumName)} explains it before asking (not sent)`,
        note: `the package has ${addendumName}, where sellers often explain their Yes answers without item numbers, so this was NOT put in the email. `
          + `Check the addendum before requesting anything. The review reported: "${String(f.reason || '').trim()}"`,
      });
    }
  }
  /**
   * 17F/17G (BRUSH CLEARANCE) ON A CONDO IS NEVER CHASED, whatever the review
   * compares it with. A past deal (2026-10-23): "SPQ 17G is marked
   * No, which does not match FHDS (Section 3A ... vegetation management
   * ordinance)". The condo exemption above covered only the fire-zone check.
   * Megan's rule: the association, not the unit owner, clears the brush.
   */
  for (const f of allFlags) {
    const cut = WILSON_CUTS.find(([test]) => f.issue !== 'not_worth_chasing' && test(f));
    if (!cut) continue;
    f.original_issue = f.issue;
    f.issue = 'not_worth_chasing';
    verify.push({
      auto: `a date, age or wording difference against a record (${cut[1]}): never asked`,
      item: [f.form, f.item].filter(Boolean).join(' '),
      short: `${String(f.reason || '').trim()} (${cut[1]}; not sent)`,
      note: `this is ${cut[1]}, which Megan does not chase with the agent, so it was NOT put in the email. `
        + `The review reported: "${String(f.reason || '').trim()}"`,
    });
  }
  for (const f of allFlags.filter((x) => isCondoBrushFlag(x, brushExempt))) {
    f.original_issue = f.issue;
    f.issue = 'condo_brush_exempt';
    verify.push({
      auto: 'condo brush clearance: the association clears it, never asked',
      item: [f.form, f.item].filter(Boolean).join(' '),
      short: `${String(f.reason || '').trim()} (a condo: the association clears the brush, so No is normally right; not sent)`,
      note: 'this is a unit-numbered (condo) address, where brush clearance belongs to the association and a No on '
        + `17F/17G is normally correct, so it was NOT put in the email. The review reported: "${String(f.reason || '').trim()}"`,
    });
  }
  for (const f of allFlags.filter(isClaimExplained6H)) {
    f.original_issue = f.issue;
    f.issue = 'claim_explained';
    verify.push({
      item: 'SPQ 6H',
      short: `${String(f.reason || '').trim()} (the claim/lawsuit described is likely the 6H claim; not sent)`,
      note: 'the item 6 explanation describes a claim, lawsuit or settlement, which is likely what 6H refers to, '
        + `so it was NOT put in the email. The review reported: "${String(f.reason || '').trim()}"`,
    });
  }
  const upkeep = allFlags.filter(isUpkeepNotProblem);
  for (const f of upkeep) {
    f.original_issue = f.issue;
    f.issue = 'upkeep_not_problem';
    verify.push({
      auto: 'the addendum describes maintenance or an upgrade, not a problem: held',
      item: [f.form, f.item].filter(Boolean).join(' ') || 'this item',
      short: `${String(f.reason || '').trim()} (probably maintenance or an upgrade, not a problem; not sent)`,
      note: 'the package mentions work on this, but it reads as routine maintenance, an upgrade or a '
        + 'replacement rather than a problem, so it was NOT put in the email. Request it only if you read it '
        + `as an actual problem. The review reported: "${String(f.reason || '').trim()}"`,
    });
  }
  if (upkeep.length) {
    console.log(`[disclosure-intake] routed to VERIFY (NOT chased): ${upkeep.length} maintenance/upgrade `
      + `flag(s): ${upkeep.map((f) => [f.form, f.item].filter(Boolean).join(' ')).join(', ')}`);
  }
  for (const f of fhdsDefault) {
    verify.push({
      auto: 'FHDS Section 3 with nothing chosen in 3B or 3C: 3B(1) and 3C(1) apply, never asked',
      item: [f.form, f.item].filter(Boolean).join(' ') || 'FHDS Section 3',
      short: `${String(f.reason || '').trim()} (often valid: 3B(1) and 3C(1) apply when nothing is checked)`,
      note: 'on the FHDS, 3B(1) and 3C(1) have no checkbox and apply when nothing else in 3B / 3C is '
        + 'checked, so this is usually a valid form (3A "is NOT" with nothing checked = 3C(1)). Check before '
        + `requesting anything. The review reported: "${String(f.reason || '').trim()}"`,
    });
  }
  for (const f of scanUnconfirmed) {
    verify.push({
      item: [f.form, f.item].filter(Boolean).join(' ') || 'this item',
      short: `${String(f.reason || '').trim() || 'flagged'} (scanned page, look at the mark`
        + `${f.pass_total ? `; ${f.pass_count} of ${f.pass_total} reads saw it` : ''})`,
      note: 'read off a SCANNED page (no text layer), where checkmarks can sit across two rows or two '
        + 'boxes. Look at the page before requesting anything. The review reported: '
        + `"${String(f.reason || '').trim()}"`
        + (f.pass_total ? ` (raised by ${f.pass_count} of ${f.pass_total} review passes)` : ''),
    });
  }
  if (fhdsDefault.length || scanUnconfirmed.length) {
    console.log(`[disclosure-intake] routed to VERIFY (NOT chased): ${fhdsDefault.length} FHDS default-option `
      + `flag(s), ${scanUnconfirmed.length} flag(s) read off scanned pages: `
      + `${[...fhdsDefault, ...scanUnconfirmed].map((f) => [f.form, f.item].filter(Boolean).join(' ')).join(', ')}`);
  }

  const addendumFlags = allFlags.filter((f) => f.issue === 'explanation_on_addendum');
  // Same reasoning as the addendum flags, one step earlier in the pipeline: the
  // section really is blank on the copy that was reviewed, but a complete copy of
  // the same form arrived in another document, so this is neither a revise nor a
  // confirm. It leaves the flag list (out of the chase email and out of
  // followupCount) and becomes a VERIFY line.
  const duplicateFlags = allFlags.filter((f) => f.issue === 'duplicate_form_copy');
  // Sorted, not in arrival order. See sortFlags: the list used to come out in
  // whatever order the model emitted it, batch by batch, so the same packet
  // produced a different running order every run. Sorting HERE, before the
  // revise/confirm split, means the email, the Process Street comment and
  // response_flags_text all share one order.
  const box19B = allFlags.filter(isSpq19B);
  if (box19B.length) console.log(`[disclosure-intake] dropped ${box19B.length} SPQ 19B flag(s): the box only says an addendum is attached`);
  const detailOnly = allFlags.filter(wantsDetailOnly);
  if (detailOnly.length) {
    console.log(`[disclosure-intake] dropped ${detailOnly.length} "explanation could say more" flag(s), the `
      + `explanation answers the question: ${detailOnly.map((f) => [f.form, f.item].filter(Boolean).join(' ')).join(', ')}`);
  }
  const followUps = allFlags.filter(isBlankFollowUpOnly);
  if (followUps.length) console.log(`[disclosure-intake] dropped ${followUps.length} "unanswered" flag(s) about a blank follow-up line under a marked question`);
  // One line per question (agent-voice onePerQuestion: SPQ 5B was asked twice, the lead report three times).
  /*
    AUTO-RESOLVED, RECORDED (Megan's approved rules, 2026-12-02, on trial): what
    the rules below drop is never shown in the red box, only counted, and kept
    with the reason in the saved record (payload auto_resolved_lines).
  */
  const autoNotes = [];
  const note = (f, why) => autoNotes.push({ item: [f.form, f.item].filter(Boolean).join(' ') || 'item', why });
  for (const f of allFlags) {
    if (!f) continue;
    if (wantsDetailOnly(f)) note(f, 'an explanation is there; it just does not say which, when or who: never asked');
    else if (isBlankFollowUpOnly(f)) note(f, 'only a blank follow-up line under a marked question: never asked');
    else if (pairNeverAsked(f)) note(f, 'two forms only touch the same topic: never asked');
    else if (isSpq19B(f)) note(f, 'SPQ 19B only says an addendum is attached: never asked');
    else if (isFactOnlyYes(f)) note(f, 'a Yes that states a fact, not a problem: never asked');
  }
  const flags = onePerQuestion(sortFlags(relabelEarthquakeFlags(allFlags).filter((f) => !wantsDetailOnly(f) && !isFactOnlyYes(f) && !pairNeverAsked(f) && !isSpq19B(f) && !isBlankFollowUpOnly(f)
    && f.issue !== 'explanation_on_addendum'
    && f.issue !== 'duplicate_form_copy'
    && f.issue !== 'cited_attachment_unseen'
    && f.issue !== 'fhds_default_option'
    && f.issue !== 'upkeep_not_problem'
    && f.issue !== 'claim_explained'
    && f.issue !== 'condo_brush_exempt'
    && f.issue !== 'not_worth_chasing'
    && f.issue !== 'addendum_unconfirmed'
    && f.issue !== 'explanation_possible_match'
    && f.issue !== 'addendum_possible_match_dup'
    && f.issue !== 'scan_unconfirmed')));
  for (const f of unseenAttachment) {
    const ref = [f.form, f.item].filter(Boolean).join(' ') || 'this item';
    verify.push({
      // Rule 1: never emailed, counted in the red box as "N attachments not in the package".
      auto: 'attachment',
      item: ref,
      note: 'the answer cites an attachment that was not among the pages reviewed, which is normal '
        + 'because only the seller-answer pages are rendered. Confirm it is in the package before '
        + `requesting anything. The review reported: "${String(f.reason || '').trim()}"`,
    });
  }
  if (unseenAttachment.length) {
    console.log(`[disclosure-intake] ${unseenAttachment.length} flag(s) claimed a cited attachment was `
      + `absent from a PARTIAL page view, routed to VERIFY (NOT chased): `
      + `${unseenAttachment.map((f) => [f.form, f.item].filter(Boolean).join(' ')).join(', ')}`);
  }
  for (const f of duplicateFlags) {
    const ref = [f.form, f.item].filter(Boolean).join(' ') || 'this item';
    const blankIn = String(f.document || '').trim();
    const completeIn = String(f.other_document || '').trim();
    verify.push({
      item: ref,
      note: `${f.form || 'this form'} arrived more than once in this delivery. `
        + `${blankIn ? `The copy in ${blankIn} has this part blank` : 'One copy has this part blank'}`
        + `${completeIn ? `, the copy in ${completeIn} does not` : ''}. A blank copy is usually a `
        + 'template bundled inside a vendor report, so confirm the executed copy is the one on file '
        + 'before requesting anything',
    });
  }
  // Seller-signed forms with no seller signature date on any copy. See
  // unsignedSellerForms: VERIFY by default, the chase email only by choice.
  // A family whose missing seller signature the review already raised is in the
  // email; listing it again in the check section says the same thing twice.
  const chasedSignature = new Set(flags
    .filter((f) => /signature/i.test(`${f.item || ''} ${f.issue || ''}`))
    .map((f) => formFamily({ code: f.form, name: f.form })));
  // An NHD already asked for (applyNhdStatementRule: its signature page is blank) is not checked again.
  const nhdAsked = Boolean(nhdInfo && nhdInfo.unsigned);
  const unsigned = unsignedSellerForms(currentForms).filter((f) => !chasedSignature.has(formFamily(f))
    && !(nhdAsked && /\bnhd\b|natural\s*hazard/i.test(`${f.code || ''} ${f.name || ''}`)));
  for (const f of unsigned) {
    const label = f.code ? `${f.code}${f.name ? ` (${f.name})` : ''}` : (f.name || 'a seller form');
    if (sellerSignatureChase()) {
      flags.push({
        form: f.code || f.name || '', item: 'seller signature', issue: 'seller_signature_missing',
        reason: 'no seller signature or signature date appears on this form',
      });
    } else {
      verify.push({
        item: `${f.code || f.name || 'Seller form'} seller signature`,
        note: `no seller signature date could be read on ${label}. It may be unsigned (an earthquake `
          + 'statement can carry only the typed name), or signed with a date the reader missed. '
          + 'Check the signature line before requesting anything',
      });
    }
  }
  if (unsigned.length) {
    console.log(`[disclosure-intake] ${unsigned.length} seller-signed form(s) with no seller signature date, `
      + `routed to ${sellerSignatureChase() ? 'the chase email' : 'VERIFY'}: `
      + `${unsigned.map((f) => f.code || f.name).join(', ')}`);
  }
  if (duplicateFlags.length) {
    console.log(`[disclosure-intake] ${duplicateFlags.length} duplicate-copy flag(s) routed to VERIFY `
      + `(NOT chased): ${duplicateFlags.map((f) => [f.form, f.item].filter(Boolean).join(' ')).join(', ')}`);
  }
  for (const f of addendumFlags) {
    const noDash = (s) => String(s || '').replace(/\s*[—–]\s*/g, ', ').trim();
    const ref = [f.form, f.item].filter(Boolean).join(' ') || 'this item';
    const where = noDash(f.document);
    const quote = noDash(f.reason);
    verify.push({
      item: ref,
      kind: 'addendum', sheet: where, form: f.form, sub: f.item,
      note: `explanation found on a separate addendum${where ? ` (${where})` : ''}; verify it covers this sub-item`
        + (quote ? `. It reads: "${quote}"` : ''),
    });
  }
  if (addendumFlags.length) {
    console.log(`[disclosure-intake] ${addendumFlags.length} item(s) explained on a separate addendum, routed to VERIFY `
      + `(NOT chased from the seller): ${addendumFlags.map((f) => [f.form, f.item].filter(Boolean).join(' ')).join(', ')}`);
  }

  // Form-version currency: flag any received form whose printed revision is OLDER
  // than the current version listed in the Current Form Versions sheet, so we can
  // request the up-to-date version from the listing side.
  const formVersions = opts.formVersions || await fetchFormVersions();
  /*
    A NEW REVISION GETS UNTIL THE FIRST OF THE NEXT MONTH (Megan, 2026-12-17; lib/form-printing):
    other agents' form libraries update on their own schedule, so a form only just superseded is a
    note for the team, not an ask to the listing agent.
  */
  const outdatedSplit = require('./lib/form-printing').splitOutdated(findOutdatedForms(currentForms, formVersions), opts.now || new Date());
  const outdated = outdatedSplit.ask;
  for (const o of outdatedSplit.note) {
    const why = `received ${o.received}; C.A.R. only just released ${o.current}, so it is asked of the agent from the 1st of next month: check whether to ask now`;
    verify.push({ item: o.name, note: `${why}.`, short: why });
  }
  const outdatedLine = (o) => `${o.name}: received ${o.received}, current ${o.current}`;
  const revisionsRead = (currentForms || []).filter((f) => f.revision).map((f) => `${f.code || f.name}=${f.revision}`).join(', ') || '(none read)';
  const versionsDebug = `versionsSheetRows=${formVersions.length} outdated=${outdated.length} | revisionsRead: ${revisionsRead}`;
  console.log(`[disclosure-intake] version check ${address}: ${versionsDebug}`);

  // Split the reconciled "still needed" into what we must REQUEST from the listing
  // side vs what our team prepares in-house. Only the listing-side items drive the
  // count, the chase email, and the status; prepared-by-us items stay visible in
  // the PS comment as our own to-do.
  const stillNeededAll = (Array.isArray(result.still_needed) ? result.still_needed : []).map((n) => fmtSfls(n, true));
  // OUR brokerage's affiliate disclosure is ours to produce, so it sits in PREPARED BY US whether
  // reconcile thought it was still needed OR wrongly counted the listing side's copy as satisfying
  // it (affiliateClaimed). It is never chased from the listing side either way.
  const preparedByUs = Array.from(new Set(
    stillNeededAll.filter(isPreparedByUs).concat(affiliateClaimed)
  ));
  /**
   * "NEED B" IS OURS. This check runs for the BUYER side, so a checklist line
   * waiting on the buyer's signature (100 Example Ave: "NHD Receipt Signed -
   * NEED B") is ours to get, not the listing side's. It stays on our list and
   * out of the email. "NEED BA" (buyer's agent) is ours too.
   */
  const ownSignature = (x) => /\bNEED\s*(B|BA)\b/i.test(String(x || ''));
  for (const x of stillNeededAll) if (ownSignature(x) && !preparedByUs.includes(x)) preparedByUs.push(x);
  const stillNeeded = stillNeededAll.filter((x) => !isPreparedByUs(x) && !ownSignature(x));
  // Anything to follow up on with the listing side = missing docs OR response flags
  // OR outdated form versions.
  const followupCount = stillNeeded.length + flags.length + outdated.length;
  const overall = followupCount ? (result.overall === 'complete' ? 'outstanding' : (result.overall || 'outstanding')) : 'complete';

  // Flag formatting. "Revise" flags (the seller's answer should be corrected) use the
  // standard wording; everything else is a confirm/clarify line. No em dashes.
  const stripDashes = (s) => String(s || '').replace(/\s*[—–]\s*/g, ', ');
  const flagRef = (f) => [f.form, f.item].filter(Boolean).join(' ');
  const isRevise = (f) => !!f.should_be || !!f.other_form || !!f.document || !!f.source
    || f.issue === 'answer_contradicts_package' || f.issue === 'detail_incomplete'
    || f.issue === 'verify_mismatch' || f.issue === 'entity_signer' || f.issue === 'seller_signature_missing'
    || f.issue === 'yes_no_explanation' || f.issue === 'unanswered' || f.issue === 'explanation_unclear'
    || f.issue === 'explanation_misplaced';
  const sourceVerb = (src) => (/(documents|instructions)\b/i.test(src) ? 'indicate' : 'indicates');
  // Type-specific wording so each correction reads like a TC, not a template.
  const reviseLine = (f) => reviseLineFor(f);
  const ISSUE_TEXT = { unanswered: 'left blank / unanswered', yes_no_explanation: 'marked Yes with no written explanation', explanation_unclear: 'the written explanation is unclear' };
  const confirmLine = (f) => `${flagRef(f)}: ${stripDashes(f.reason) || ISSUE_TEXT[f.issue] || 'please confirm this item'}`;
  const flagLine = (f) => (isRevise(f) ? reviseLine(f) : confirmLine(f));
  const reviseFlags = flags.filter(isRevise);
  const confirmFlags = flags.filter((f) => !isRevise(f));

  // BIW alert: a Buyer Inspection Waiver should NOT be forwarded to the buyer with the
  // disclosures. If one is in the package, flag it for removal (internal note, not the
  // chase email). Matches BIW specifically — never the BIA buyer inspection ADVISORY.
  const biwFound = (received || []).some((f) => /\bbiw\b|buyer'?s?\s*inspection\s*waiver|waiver\s*of\s*(the\s*)?(right\s*to\s*)?inspect|inspection\s*waiver/i.test(`${f.code || ''} ${f.name || ''}`));
  const biwAlert = biwFound
    ? 'ACTION: A Buyer Inspection Waiver (BIW) is in this package. Remove it before forwarding the disclosures to the buyer.'
    : '';

  // Exempt-seller heads-up: never silently retire the TDS/SPQ. Tell the TC the deal
  // is on the exempt path so the master compliance list gets flipped and confirmed.
  const exemptAlert = exemptInfo.exempt
    ? 'ACTION: An Exempt Seller Disclosure (ESD) is in this package, so this is an exempt-seller deal. '
      + 'The ESD substitutes for the TDS and SPQ (both retired). The FHDS and Residential Earthquake Hazards Report are not required on the exempt path, and the WHSD is'
      + (exemptInfo.whsdReceived ? ' received.' : ' still needed (added to the listing-side request).')
      + ' Update the master compliance list to the exempt path.'
    : '';

  // Historical heads-up. Sits with the exempt alert deliberately: this is the alert
  // that explains why the exempt one is ABSENT on a delivery that contained an ESD.
  const byAge = historical.filter((f) => f.vintage && f.vintage.reason === 'age').length;
  const byParty = historical.length - byAge;
  const historicalWhy = [
    byAge ? `${byAge} signed more than ${HISTORICAL_AFTER_MONTHS} months ago` : '',
    byParty ? `${byParty} naming a seller who is not this deal's, with no signature date` : '',
  ].filter(Boolean).join(' and ');
  const historicalAlert = historical.length
    ? `NOTE: ${historical.length} document(s) in what has been received read as a PRIOR TRANSACTION on this `
      + `property (${historicalWhy}). They are NOT counted toward this file and did NOT affect the `
      + 'disclosure path (an exempt-seller disclosure among them does not make this an exempt deal). '
      + 'Request the current seller\'s versions of anything still outstanding.'
    : '';
  if (historical.length) console.warn(`[disclosure-intake] ${address}: ${historicalAlert}`);
  // Megan's note only (never the agent's email): the leases were seen and set aside.
  const leaseNote = leases.length
    ? `NOTE: ${leases.length} tenant lease document(s) (leases, estoppels, lease addenda and notices) were set aside: not disclosures for this sale, and not counted toward it.`
    : '';

  const psComment =
    `Disclosure intake — ${address}\n` +
    `Status: ${overall} | ${present.length} of the required disclosures received; ${stillNeeded.length} to request, ${flags.length} response(s) to clarify\n\n` +
    (biwAlert ? `** ${biwAlert} **\n\n` : '') +
    (exemptAlert ? `** ${exemptAlert} **\n\n` : '') +
    (historicalAlert ? `** ${historicalAlert} **\n\n` : '') +
    (leaseNote ? `${leaseNote}\n\n` : '') +
    // High, next to the alert, not down with the reference lists: this changes what
    // the package IS, so a TC has to see it before reading anything below.
    (historical.length ? `PRIOR SALE / HISTORICAL (not counted, request current versions):\n${bullets(historical, vintageLabel)}\n\n` : '') +
    // Order is deliberate: everything that needs a DECISION comes first (what is wrong, what a
    // human must judge, what to confirm), then what to chase, then the reference lists. VERIFY in
    // particular must sit high: the addendum-explanation routing sends real work there (17 items
    // on 8 Willow Way), and buried under the reference lists it gets skimmed, which is exactly
    // how a genuinely unexplained answer would slip through.
    (outdated.length ? `OUTDATED VERSIONS (request current):\n${bullets(outdated, outdatedLine)}\n\n` : '') +
    (reviseFlags.length ? `RESPONSES TO REVISE:\n${bullets(groupReviseLines(reviseFlags), (x) => x)}\n\n` : '') +
    (verify.length ? `VERIFY:\n${bullets(verify, (x) => `${x.item}: ${x.note}`)}\n\n` : '') +
    (confirmFlags.length ? `RESPONSES TO CONFIRM:\n${bullets(confirmFlags, confirmLine)}\n\n` : '') +
    `TO REQUEST FROM LISTING SIDE:\n${bullets(stillNeeded, (x) => x)}\n\n` +
    `RECEIVED:\n${bullets(present, (x) => x)}\n\n` +
    (preparedByUs.length ? `PREPARED BY US (do not request):\n${bullets(preparedByUs, (x) => x)}\n\n` : '') +
    (confirmedReadings.length ? `CONFIRMED (we checked these):\n${bullets(confirmedReadings, (x) => x)}\n\n` : '') +
    (na.length ? `NOT APPLICABLE / LATER:\n${bullets(na, (x) => `${x.item}: ${x.note}`)}\n` : '');

  // Ready-to-send chase email. Zap B drops this into a Gmail draft. No em dashes (Megan's
  // standing preference); it's a draft she reviews, so greeting/recipient are finalized then.
  const signer = process.env.DISCLOSURE_SIGNER_NAME || 'Megan';
  const chaseEmailSubject = `Outstanding disclosures for ${address}`;
  let chaseEmailBody;
  /*
    THE ANSWER LINES IN MEGAN'S VOICE (agent-voice, 2026-11-03: "it needs to
    stop reading so AI"): short, grouped, every question named once, checked
    in code. null = the writer's answer failed its check, so the plain lines
    below are used instead.
  */
  /*
    THE EMAIL, TRIAGED, GROUPED AND WRITTEN IN HER VOICE (lib/email-triage,
    Megan 2026-12-02, after a past deal). Only the must-asks go in, under
    at most 5 bold topics with a checklist under each; the rest is held back
    and listed, with what needs a human glance, in the red box above the draft.
    The audit above is untouched.
  */
  const knownSellers = (opts.sellerNames || []).filter(Boolean);
  const setAside = groupBySigning(historical).map((g) => ({
    item: g.codes,
    why: `${g.signed ? `signed ${g.signed}` : 'no signature date'}, seller ${g.seller || 'not readable'}. `
      + (knownSellers.length
        ? `Keeva's seller is ${knownSellers.join(', ')}.`
        : "Keeva does not have this deal's seller yet. If this IS the seller, these forms are in hand: take them off the request below."),
  }));
  const composed = await composeEmail({
    flags,
    verify,
    autoNotes,
    // Said in the red box on the draft itself: set aside in silence, it looked like nothing came in (Megan, 2026-12-16).
    setAside,
    stillNeeded,
    outdated,
    firstName: String(greetName(senderName) || '').trim(),
    call: opts.plainLines ? null : callClaudeShared,
    model: MODEL,
    note: address,
  });
  if (composed.topics.length) {
    let body = composed.bodyText;
    // A prior sale's paperwork set aside: one plain sentence before her sign-off.
    if (historical.length) {
      body = body.replace(EMAIL_SIGN_OFF, "Some of the documents sent look like they are from a previous sale of this property, so we set those aside. Please send the current seller's versions.\n\n" + EMAIL_SIGN_OFF);
    }
    chaseEmailBody = `${body}\n\n${signer}`;
  } else {
    // Nothing to ask: a short confirmation, so an empty body is never ambiguous.
    chaseEmailBody = 'Thank you! This is received.';
  }
  // Backstop for Megan's no-em-dash rule across the whole email body.
  chaseEmailBody = stripDashes(chaseEmailBody);
  const checkBox = { text: composed.boxText, html: composed.boxHtml };

  // A dropped document is SILENT data loss: the 413 backstop discards the biggest doc to
  // make the request fit, and that is almost always the disclosure package itself. Every
  // form in it then reads as "never received" and gets chased from the listing side. This
  // must surface in the output the human actually reads, not only in an ephemeral log.
  const droppedList = Array.isArray(droppedDocs) ? droppedDocs.filter(Boolean) : [];
  const droppedAlert = droppedList.length
    ? `WARNING: ${droppedList.length} document(s) were too large to send to the model and were NOT reviewed: `
      + `${droppedList.join(', ')}. Any form inside them is reported as missing. Re-run with these split up before trusting this result.`
    : '';
  if (droppedList.length) console.error(`[disclosure-intake] ${address}: ${droppedAlert}`);

  // Like a dropped doc, an INCOMPLETE answer review is silent-miss territory: the forms are
  // recorded but their seller answers weren't audited (a page failed to render, or the selection
  // was capped). Report zero flags in that case could read as "all clear", so say so explicitly.
  const auditIncompleteAlert = reviewIncomplete
    ? 'NOTE: the seller-answer audit did not fully complete for this delivery (a document could not be rendered '
      + 'or the Q&A selection was capped). Forms received are accurate, but do not read a lack of answer flags as '
      + 'a clean bill — spot-check the seller Q&A forms (TDS/SPQ and similar) manually.'
    : '';
  if (reviewIncomplete) console.warn(`[disclosure-intake] ${address}: ${auditIncompleteAlert}`);

  const payload = {
    property_address: address,
    gmail_thread_id: threadId,
    // NOTE: overall_status is deliberately left alone. Zapier/Process Street may filter on
    // its existing values, so a new enum could break the downstream flow silently. The
    // drop is surfaced as its own field instead; map dropped_alert into the email/PS card.
    overall_status: overall,
    dropped_docs_text: droppedList.join(', '),
    dropped_alert: droppedAlert,
    audit_incomplete: !!reviewIncomplete,
    audit_incomplete_alert: auditIncompleteAlert,
    still_needed_count: stillNeeded.length,
    response_flags_count: flags.length,
    outdated_count: outdated.length,
    followup_count: followupCount,
    // Received Count = how many of THIS deal's required disclosures are in hand
    // (meaningful for a TC). The raw count of distinct forms parsed across all
    // deliveries is kept separately as received_forms_total for diagnostics.
    received_count: present.length,
    received_forms_total: received.length,
    still_needed_text: stillNeeded.join(', '),
    prepared_by_us_text: preparedByUs.join(', '),
    response_flags_text: flags.map(flagLine).join('; '),
    outdated_versions_text: outdated.map(outdatedLine).join('; '),
    // Newline-joined variants. Map these instead of the *_text fields above when the destination
    // wants one item per line: nothing downstream then has to split on a separator, so a value
    // containing a comma (an address, "2,836 sqft", a trust name, a quoted explanation) survives
    // intact. The *_text fields are left exactly as they were so existing mappings keep working.
    still_needed_lines: stillNeeded.join('\n'),
    prepared_by_us_lines: preparedByUs.join('\n'),
    response_flags_lines: flags.map(flagLine).join('\n'),
    outdated_versions_lines: outdated.map(outdatedLine).join('\n'),
    verify_lines: verify.map((v) => `${v.item}: ${v.note}`).join('\n'),
    biw_found: biwFound ? 'yes' : 'no',
    biw_alert: biwAlert,
    exempt_seller: exemptInfo.exempt ? 'yes' : 'no',
    exempt_alert: exemptAlert,
    historical_count: historical.length,
    historical_alert: historicalAlert,
    historical_text: historical.map(vintageLabel).join('; '),
    set_aside_lines: setAside.map((x) => `${x.item}: ${x.why}`).join('\n'),
    lease_note: leaseNote,
    lease_text: leases.map(vintageLabel).join('; '),
    historical_lines: historical.map(vintageLabel).join('\n'),
    context_debug: debugContext,
    versions_debug: versionsDebug,
    summary: result.summary || '',
    ps_comment: psComment,
    // Same report as HTML, for a destination that renders HTML (a Gmail draft body), where the
    // plain version's newlines collapse into one wall of text. Dashes stripped, per the standing
    // no-em-dash rule, since this is what lands in the draft.
    ps_comment_html: commentToHtml(stripDashes(psComment)),
    // Same report as Markdown, for Process Street: bold section headings, newlines preserved.
    ps_comment_md: commentToMarkdown(stripDashes(psComment)),
    chase_email_subject: chaseEmailSubject,
    chase_email_body: checkBox.text + chaseEmailBody,
    // The draft goes out as an HTML email, where a newline is only whitespace, so the plain body
    // arrives as one unbroken paragraph. Map THIS into the Gmail draft with Body Type = html.
    // Empty (not an empty <p>) when there is nothing to chase, so the Zap's followup_count check
    // still behaves.
    chase_email_body_html: chaseEmailBody ? checkBox.html + (composed.topics.length ? `${composed.bodyHtml}\n<p style="margin:0 0 8px 0">${signer}</p>` : commentToHtml(chaseEmailBody)) : '',
    // What was held back and what needs a human glance, kept with the deal (never deleted).
    held_back_lines: composed.heldLines.join('\n'),
    needs_glance_lines: composed.glanceLines.join('\n'),
    // What the approved rules settled without a person (Megan, 2026-12-02, on trial), with the reason: the saved record.
    auto_resolved_lines: composed.autoLines.join('\n'),
    auto_resolved_count: composed.auto.length,
    // For the draft record (lib/draft-record, 2026-12-02): where every item landed, kept with the draft so a sent reply can be compared later.
    email_record: {
      written: composed.written, rejected: composed.rejected || [], glance: composed.glance, held: composed.held, auto: composed.auto,
      // Why each emailed item was asked (the deal's facts), so the same situation can be recognized on other deals (2026-12-03).
      items: composed.topics.flatMap((t) => t.items.map((f) => ({ ref: [f.form, f.item].filter(Boolean).join(' '), issue: f.issue || '', scan: !!f.from_scan, reads: f.pass_total ? `${f.pass_count}/${f.pass_total}` : '', document: f.document || '', reason: f.reason || '' }))),
      hasAddendum: presentCodes.has('TOA') || presentCodes.has('ADM') || presentCodes.has('APD'),
    },
    attachments_not_in_package: composed.attachments,
    // Items that need a human decision (Needs a human glance): tracked per run (step 4).
    human_decision_count: composed.glance.length,
    email_summary: [composed.summary.head, ...composed.summary.flags].join(' '),
    result: { present, still_needed: stillNeeded, prepared_by_us: preparedByUs, confirmed: confirmedReadings, verify, not_applicable: na, response_flags: flags, outdated_versions: outdated, historical: historical.map(vintageLabel) },
  };

  if (opts.extraPayload) Object.assign(payload, opts.extraPayload);
  console.log(`[disclosure-intake] ${address}: ${overall} — ${stillNeeded.length} to request, ${flags.length} response flag(s), `
    + `${preparedByUs.length} prepared by us, ${historical.length} quarantined as prior-sale`);
  if (typeof opts.deliver === 'function') await opts.deliver(payload);
  else await sendCallback(callback, payload);
  return payload;
}

// Exposed for checks/vintage-partition.js, following lib/skip-gate.js's _internal
// convention. Netlify only reads exports.handler, so this is inert in production -
// and the vintage bands decide whether a disclosure counts at all, which is not a
// thing to leave provable only by deploying and emailing a package at it.
module.exports._internal = { isAddendumFile, isAddendumForm, planBatches, markUnseenAddendum, offItsSubject, keptToItsSubject, readsAgree, itemCode, reviewFlagKey, unionReviewFlags, priorSalePages, applyTdsSectionIIIRule, formMatchesKey, findOutdatedForms, claimsPresentFormMissing, historicalFormCodes, isSellerAddendum, splitLeasePaperwork, isLeaseDocument, applyNhdStatementRule, isBlockedName, is7ACoveredBy7B, isSolarDateVsRecord, isMeteringTierWording, isCondoBrushFlag, rewriteCodeRemarks, LIST_CODE_GLOSSARY, fetchAuditListByAddress, isBlankFollowUpOnly, isClaimExplained6H, validateAddendumFlags, reviseLineFor, isSpq19B, reviewUnits, packReviewBatches, renderPagesAsImages, renderQAPageImages, isUpkeepNotProblem, pairNeverAsked, isFactOnlyYes, isTdsSectionIII, validateAddendumFlags, checkBeforeSending, greetName, wantsDetailOnly, groupReviseLines, reviseLineFor, routeUnconfirmedFlags, unsignedSellerForms, requiresSellerSignature, selectQAPagesFromText, pdfPageTexts, pageTextLen, QA_FORM_CODES, eqStatementLayout, markEqBookletStatements, relabelEarthquakeFlags, parseSignedDate, isDealSeller, vintageOf, partitionByVintage, mergeForms, vintageLabel, applyExemptSellerRules, nameTokens, dealSellerTokens, isDifferentParty, verifyItemDisposition, RX_SPQ, RX_FHDS };

// The audit, for the job pipeline (lib/intake-job.js + disclosure-intake-job-*).
// Same functions the handler below uses, so the two paths cannot drift.
module.exports.core = {
  QA_FORM_CODES, citesAnUnseenAttachment, offItsSubject, keptToItsSubject,
  loadDocuments, planBatches, identifyForms, reviewAnswers, combineIdentifyReview, historicalFormCodes,
  mergeBatchResults, reconcileAndCallback, sendCallback, pdfPageCount, mergeForms, renderPagesAsImages,
  pdfPageTexts, normalizeAddress, blobsConfig, STATE_STORE, CALLBACK_URL_ENV, EMPTY_KEY_ANSWERS,
  // The plain facts (2026-12-03): the switch, and the prior-sale pages the review skips.
  setPlainFacts, plainFactsOn, priorSalePages,
  setReviewPasses, reviewPasses,
  // For Google Drive folder links (lib/drive-share.js): the same limits and name rules as a zip.
  isBlockedName, MAX_DOC_BYTES, MAX_UNZIP_TOTAL_BYTES,
};

exports.handler = async function (event) {
  // How much of this invocation is left is what decides whether the one-draft hold
  // can afford to run. See claimCallbackSlot.
  invocationStartedAt = Date.now();
  // Parsed through lib/parse-body rather than a bare JSON.parse so that (a) a
  // base64 or form-encoded body is RECOVERED instead of rejected, and (b) when
  // the body genuinely cannot be parsed the log NAMES THE CAUSE. The previous
  // one-liner here logged only "invalid JSON body", which is unactionable: it
  // discarded the length, the content type, the base64 flag and the offending
  // characters, i.e. everything that distinguishes a 6MB truncation from an
  // unescaped quote in a Zapier field. See that module's header.
  const parsed = parseRequestBody(event);
  if (!parsed.ok) {
    console.error(`[disclosure-intake] invalid request body - ${parsed.diagnostic}`);
    return { statusCode: 400 };
  }
  const body = parsed.body;
  // Only set when the body had to be recovered. Worth a line in the logs: it
  // means the caller is not posting clean JSON and should be corrected upstream.
  if (parsed.note) console.warn(`[disclosure-intake] ${parsed.note}`);

  // Modes:
  //   default       — { documents, ... }            ingest + reconcile + callback (single delivery)
  //   accumulate     — { documents, batchId,
  //                      accumulate_only:true }       ingest only, NO callback (per-attachment loop)
  //   finalize       — { batchId, finalize:true }     reconcile the batch's deal + callback once
  const {
    auditList, documents, propertyAddress = '', callbackUrl, threadId = '',
    accumulate_only: accumulateOnly = false, finalize = false, batchId = '',
  } = body;
  // Who sent the disclosures, for "Hi Amy," (Zapier maps the Gmail From Name).
  const senderName = body.senderName || body.sender_name || '';
  const callback = callbackUrl || CALLBACK_URL_ENV;
  // Gmail thread of the triggering email, passed straight through to the callback so
  // Zap B can draft the chase as a reply in that thread. Accept threadId or thread_id.
  const gmailThreadId = threadId || body.thread_id || '';

  try {
    const store = getStore(blobsConfig(STATE_STORE));

    // FINALIZE: a batch of accumulate-only POSTs is done. Gather every per-delivery
    // slot written for this batch, merge them into the deal's persistent received set
    // (done here, single-threaded, so it's race-free), reconcile, and call back once.
    if (finalize) {
      let address = canonicalAddress(propertyAddress || '');
      if (!address && batchId) {
        const map = await store.get('batch:' + batchId, { type: 'json' });
        address = (map && map.address) || '';
      }
      if (!address) {
        // Nothing was accumulated for this batch (e.g. a non-disclosure email where
        // everything got filtered out). Skip quietly rather than emit an error.
        console.warn(`[disclosure-intake] finalize: nothing accumulated for batch ${batchId || 'n/a'}, skipping`);
        return { statusCode: 200 };
      }
      const key = normalizeAddress(address);
      const slotKeys = [];
      let batchForms = [];
      let batchFlags = [];
      const batchKeyAnswers = { ...EMPTY_KEY_ANSWERS };
      if (batchId) {
        const listing = await store.list({ prefix: `recv:${batchId}:` });
        for (const b of (listing.blobs || [])) {
          slotKeys.push(b.key);
          const item = await store.get(b.key, { type: 'json' });
          if (item && Array.isArray(item.forms)) batchForms = mergeForms(batchForms, item.forms);
          if (item && Array.isArray(item.responseFlags)) batchFlags = batchFlags.concat(item.responseFlags);
          if (item && item.keyAnswers) {
            if (batchKeyAnswers.spq_7e === 'na' && item.keyAnswers.spq_7e && item.keyAnswers.spq_7e !== 'na') batchKeyAnswers.spq_7e = item.keyAnswers.spq_7e;
            if (batchKeyAnswers.hoa_any_no === 'na' && item.keyAnswers.hoa_any_no && item.keyAnswers.hoa_any_no !== 'na') batchKeyAnswers.hoa_any_no = item.keyAnswers.hoa_any_no;
            if (batchKeyAnswers.fire_clearance === 'na' && item.keyAnswers.fire_clearance && item.keyAnswers.fire_clearance !== 'na') {
              batchKeyAnswers.fire_clearance = item.keyAnswers.fire_clearance;
              if (item.keyAnswers.fire_clearance_item) batchKeyAnswers.fire_clearance_item = item.keyAnswers.fire_clearance_item;
            }
            batchKeyAnswers.fhds = mergeFhdsAnswer(batchKeyAnswers.fhds, item.keyAnswers.fhds);
            if (batchKeyAnswers.tds_section_iii === 'na' && item.keyAnswers.tds_section_iii && item.keyAnswers.tds_section_iii !== 'na') batchKeyAnswers.tds_section_iii = item.keyAnswers.tds_section_iii;
            mergeSpqPrinting(batchKeyAnswers, item.keyAnswers);
          }
        }
      }
      const prior = (await store.get(key, { type: 'json' })) || { address, received: [] };
      const received = mergeForms(prior.received, batchForms);
      await store.setJSON(key, { address, received, updatedAt: Date.now() });
      console.log(`[disclosure-intake] finalize ${address}: merged ${batchForms.length} from ${slotKeys.length} slot(s) -> ${received.length} total`);
      for (const k of slotKeys) { try { await store.delete(k); } catch (e) { /* cleanup best-effort */ } }
      await reconcileAndCallback(address, received, auditList, callback, batchFlags, batchKeyAnswers, gmailThreadId, [], false, senderName);
      return { statusCode: 200 };
    }

    // INGEST: load + identify this delivery's documents.
    const docs = await loadDocuments(documents);
    if (!docs.length) {
      // An empty delivery is normal in a loop (e.g. the body-Drive-links POST when an
      // email has only attachments). Skip quietly in accumulate mode.
      if (accumulateOnly) { console.log('[disclosure-intake] accumulate-only with no documents, skipping'); return { statusCode: 200 }; }
      throw new Error('No documents could be loaded (need fetchable url or base64)');
    }

    const { propertyAddress: detectedAddr, forms: newForms, responseFlags: newFlags = [], keyAnswers: newKeyAnswers = {}, dropped, reviewIncomplete = false } = await identifyFormsChunked(docs);
    if (dropped && dropped.length) console.warn(`[disclosure-intake] dropped oversized doc(s) to fit the model: ${dropped.join(', ')}`);
    const address = canonicalAddress(detectedAddr || propertyAddress || '');
    if (!address) throw new Error('Could not read a property address from the documents');
    const key = normalizeAddress(address);
    console.log(`[disclosure-intake] ${address}: identified ${newForms.length} form(s) in this delivery`);

    // ACCUMULATE-ONLY (per-attachment loop): write this delivery's forms to a UNIQUE
    // per-delivery slot keyed by batch (no shared read-modify-write, so concurrent
    // background functions can't clobber each other). finalize merges the slots later.
    if (accumulateOnly) {
      const slot = `recv:${batchId || 'nobatch'}:${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
      await store.setJSON(slot, { address, forms: newForms, responseFlags: newFlags, keyAnswers: newKeyAnswers });
      if (batchId) await store.setJSON('batch:' + batchId, { address, updatedAt: Date.now() });
      console.log(`[disclosure-intake] ${address}: accumulate-only, stored ${newForms.length} form(s), ${newFlags.length} flag(s) in slot (batch ${batchId || 'n/a'})`);
      return { statusCode: 200 };
    }

    // SINGLE DELIVERY: accumulate into the persistent set + reconcile + callback now.
    const prior = (await store.get(key, { type: 'json' })) || { address, received: [] };
    const received = mergeForms(prior.received, newForms);
    await store.setJSON(key, { address, received, updatedAt: Date.now() });
    console.log(`[disclosure-intake] ${address}: ${received.length} form(s) received so far (was ${prior.received.length})`);
    await reconcileAndCallback(address, received, auditList, callback, newFlags, newKeyAnswers, gmailThreadId, dropped, reviewIncomplete, senderName);
    return { statusCode: 200 };
  } catch (err) {
    console.error('[disclosure-intake] ERROR:', err.message);
    // Stay quiet on accumulate-only ingest errors (finalize will surface real issues);
    // only emit an error callback for visible single-delivery / finalize calls.
    if (!accumulateOnly) {
      await sendCallback(callback, {
        property_address: propertyAddress || '',
        gmail_thread_id: gmailThreadId,
        overall_status: 'error',
        still_needed_count: 0,
        received_count: 0,
        still_needed_text: '',
        summary: '',
        ps_comment: `Disclosure intake check could not complete: ${err.message}`,
        result: { present: [], still_needed: [], verify: [], not_applicable: [] },
      });
    }
    return { statusCode: 500 };
  }
};
