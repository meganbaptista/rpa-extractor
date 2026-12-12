// netlify/functions/lib/form-conditions.js
//
// WHAT THE C.A.R. FORMS THEMSELVES PRINT ABOUT WHEN A FOLLOW-UP APPLIES
// (Megan, 2026-11-24, with the form; made general 2026-12-03). Some follow-ups
// apply only "If yes to" a sub-question: when that sub-question is No, the
// follow-up is not owed and is never asked. Data, read off the forms, never off
// a deal: add a line when a form prints another "If yes to ..." condition.
// Items are matched by the form's own item code (lib/item-code), so "SPQ 7F",
// "7F" and "Item 7F" are one.

const { itemCode } = require('./item-code');

const FOLLOW_UP_ONLY_IF_YES = [
  // SPQ 7F: Notes 1 and 2 (the list of improvements, the permit copies) apply only "If yes to F(1)".
  { form: 'SPQ', item: '7F', onlyIfYes: ['7F(1)'], printed: 'Notes 1 and 2 apply only "If yes to F(1)"' },
];

/** The review says this sub-question is answered No: by its code ("F(1) ... marked No") or as "the follow-up ... marked No". */
function subMarkedNo(reason, sub) {
  const code = String(sub || '').toUpperCase();
  const m = /^(\d+)([A-Z])\((\d+)\)$/.exec(code);
  const named = m ? `(?:${m[1]}\\s*)?${m[2]}\\s*\\(\\s*${m[3]}\\s*\\)` : code.replace(/[()]/g, '\\$&');
  return new RegExp(`(?:\\b${named}|\\bfollow-?up\\b)[^.;]{0,90}\\b(?:is\\s+|was\\s+)?(?:marked|answered|checked)\\s+No\\b`, 'i').test(String(reason || ''));
}

/**
 * A "no explanation" (or missing-detail) flag on a follow-up that the form says
 * applies only "If yes to" a sub-question the review found answered No: not owed.
 */
function followUpNotOwed(f) {
  if (!f || !['yes_no_explanation', 'detail_incomplete'].includes(f.issue)) return false;
  const code = itemCode(f.form, f.item);
  const rule = FOLLOW_UP_ONLY_IF_YES.find((r) => String(r.form).toUpperCase() === String(f.form || '').trim().toUpperCase() && itemCode(r.form, r.item) === code);
  return Boolean(rule && rule.onlyIfYes.some((sub) => subMarkedNo(f.reason, sub)));
}

/*
  FORMS EVERY BUYER RECEIVES ARE NEVER EVIDENCE ABOUT THE PROPERTY (Megan,
  2026-11-24: the BHAA "goes to every buyer, HOA or not"; made general
  2026-12-03, group 2). These C.A.R. advisories are in nearly every package
  whatever the property is, so their PRESENCE proves nothing: a flag resting on
  one alone is dropped. Data: add an advisory here when it goes to every buyer.
*/
const EVERY_BUYER_GETS = [
  { code: 'BHAA', name: /buyers?['\u2019]?\s+home\s*owners?['\u2019]?\s+association\s+advisory/i },
  { code: 'SBSA', name: /statewide\s+buyer\s+(?:and|&)\s+seller\s+advisory/i },
  { code: 'BIA', name: /buyer['\u2019]?s?\s+investigation\s+advisory/i },
  { code: 'WFA', name: /wire\s+fraud(?:\s+and\s+electronic\s+funds\s+transfer)?\s+advisory/i },
  { code: 'FHDA', name: /fair\s+housing\s+(?:and\s+discrimination\s+)?advisory/i },
  { code: 'MCA', name: /market\s+conditions\s+advisory/i },
  { code: 'BHIA', name: /buyer\s+homeowners['\u2019]?\s+insurance\s+advisory/i },
];
// Real evidence beside it: a Yes answer, or a document about THIS property (dues, CC&Rs, the prelim, HOA papers, a report, a permit, an invoice).
const OTHER_EVIDENCE = /\b(?:marked|answered|checked)\s+yes\b|\bis\s+yes\b|\bdues\b|\bcc&?rs\b|\bprelim\w*|\btitle\s+report\b|\bhoa\s+(?:documents?|docs|statement|demand|certificate|minutes|budget)\b|\breport\b|\bpermit\w*\b|\binvoice\b|\bstatement\s+of\s+information\b/i;

/** The flag's only evidence is the presence of a form every buyer receives. */
function restsOnlyOnEveryBuyerForm(f) {
  if (!f) return false;
  const text = `${f.reason || ''} ${f.document || ''} ${f.other_form || ''}`;
  const cites = EVERY_BUYER_GETS.some((a) => a.name.test(text) || new RegExp(`\\b${a.code}\\b`).test(text));
  if (!cites) return false;
  // Strip the advisory names before looking for other evidence (the BHAA's own title says "association").
  let rest = text;
  for (const a of EVERY_BUYER_GETS) rest = rest.replace(a.name, ' ').replace(new RegExp(`\\b${a.code}\\b`, 'g'), ' ');
  return !OTHER_EVIDENCE.test(rest);
}

/*
  AN UNCHECKED TDS BOX MEANS "NOT ON THE PROPERTY" (Megan, 2026-11-24: "Pool
  is checked but the Pool/Spa Heater and its type are left blank" was asked; a
  pool with no heater is a complete answer; made general 2026-12-03, group 2).
  The TDS Section II A list is answered by its checks: a box left unchecked is
  an answer. So a TDS II A box is asked about only when something OUTSIDE that
  list says the item exists (another form, a report, the AVID, an addendum, a
  photo). Decided by the box itself, never the wording: the flag says THIS box
  is the blank one, and cites nothing beyond the list. A box that IS checked
  with its own detail blank ("220 Volt Wiring is checked, but the location is
  blank") is still asked.
*/
// Another form by its CODE (capitals only: the heater line's own "Gas/Solar/Electric" is not the SOLAR form), or a document by its word.
const BEYOND_THE_LIST_FORM = /\b(?:SPQ|AVID|ESD|SOLAR|FHDS|MLS)\b/;
const BEYOND_THE_LIST_DOC = /\b(?:inspection|inspector|report|addendum|overflow|invoice|permit|photo|appraisal|prelim)\b/i;
function uncheckedTdsBoxIsAnAnswer(f) {
  if (!f || !/^tds$/i.test(String(f.form || '').trim()) || !/^II\s*A\b/i.test(String(f.item || '').trim())) return false;
  if (String(f.other_form || '').trim() || String(f.document || '').trim()) return false;
  const why = String(f.reason || '');
  if (BEYOND_THE_LIST_FORM.test(why) || BEYOND_THE_LIST_DOC.test(why)) return false;
  const own = String(f.item || '').replace(/^II\s*A\s*[,:-]?\s*/i, '').trim();
  const head = own.split(/[\s(]/)[0];
  if (!head) return false;
  // Filed under "Pool" or "Spa", but the blank is the heater's, a box of its own (2026-12-11): same answer, unless the heater IS checked.
  if (/^(?:pool|hot tub|spa)\b/i.test(own) && /\bpool\/spa heater\b[^.]*\bblank\b/i.test(why) && !/\bpool\/spa heater\b[^.]{0,30}\b(?:is|was)\s+(?:checked|marked)\b/i.test(why)) return true;
  const at = why.toLowerCase().indexOf(head.toLowerCase());
  if (at < 0) return false;
  const after = why.slice(at, at + 160);
  // THIS box checked (its detail is what is blank): still asked.
  if (/^\S+(?:\s+\S+){0,4}?\s+(?:box\s+)?(?:is|was)\s+(?:checked|marked)\b/i.test(after)) return false;
  // THIS box the blank one.
  return /\b(?:left\s+blank|is\s+blank|are\s+blank|not\s+checked|unchecked|is\s+not\s+marked|are\s+not\s+marked)\b/i.test(after);
}

/*
  FHDS SECTION 2 ONLY NEEDS A MARK (Megan, 2026-12-03: 2B(1)-(6) and 2C(1)-(12)
  "should all have checkmarks yes or no. NOTE: explanations are not required";
  the form: "Seller is not obligated to explain"). A review note on a 2B/2C line
  that is anything but a missing mark (a cross-check between lines, such as
  2C(3) against 2B(6)'s gutter covers, or an explanation for a Yes) is never
  asked. A missing mark still is (lib/fhds-rules decides it from the boxes).
*/
function fhdsSection2BeyondAMark(f) {
  if (!f || !/^fhds$/i.test(String(f.form || '').trim())) return false;
  if (!/^2\s*[BC]\s*\(?\s*\d+/i.test(itemCode(f.form, f.item).toUpperCase())) return false;
  return f.issue !== 'unanswered';
}

/*
  WHAT AN ITEM ASKS ABOUT, AS THE FORM PRINTS IT (Megan, 2026-11-05 and 11-24
  on TDS C8: "10A doesn't match what C8 is asking for", "I think C8 is more like
  exterior grounds"; made general 2026-12-04, group 2). For each item here:
    subject      the item's own subject: an ask to change its answer stands only
                 when its evidence is about this;
    elsewhere    what belongs to ANOTHER item (C8: water inside the house is SPQ
                 10A's business). When an ask's reason mixes both, only the
                 parts about the item's own subject are kept, so the line is
                 written about that subject, never the other.
  Data, read off the forms: add a line for another item the same way.
*/
const ITEM_SUBJECTS = [
  {
    form: 'TDS', item: 'C8', asks: 'flooding, drainage or grading problems (the exterior grounds)',
    subject: /\b(flood\w*|drainage|drain(?:s|ing)?\s+(?:issue|problem|toward|into|onto)|grad(?:e|ing)\b|standing\s+water|ponding|pond(?:s|ed)?\b|run-?off|erosion|slope\s+(?:issue|problem|failure)|sump\s+pump)/i,
    elsewhere: /\b(?:SPQ\s*)?10\s*A\b|water\s+intrusion|intrud\w*|leak\w*|into\s+the\s+(?:garage|house|home|basement|crawl\s*space)/i,
  },
];
const subjectRule = (f) => f && ITEM_SUBJECTS.find((r) => r.form === String(f.form || '').trim().toUpperCase() && itemCode(r.form, r.item) === itemCode(f.form, f.item));

/** An ask to change an item's answer whose evidence is not about that item's subject: not that item's ask. */
function offItsSubject(f) {
  const r = subjectRule(f);
  return Boolean(r && f.issue === 'answer_contradicts_package' && !r.subject.test(`${f.reason || ''} ${f.document || ''}`));
}

/** A reason mixing the item's subject with another item's: keep only the parts about its own subject. */
function keptToItsSubject(f) {
  const r = subjectRule(f);
  const reason = String((f && f.reason) || '');
  if (!r || !r.elsewhere.test(reason)) return f;
  const own = reason.split(/(?<=[.;])\s+|,\s+and\s+|\s+and\s+(?=(?:states|says|notes|discloses|the\s+\w+))/i)
    .filter((part) => r.subject.test(part) && !r.elsewhere.test(part.replace(r.subject, '')));
  if (!own.length) return f;
  return { ...f, reason: `the seller discloses ${own.join('; ').replace(/^(?:the seller\s+)?(?:states|says|notes|discloses)\s+/i, '').trim()}` };
}

/*
  ITEMS NAMED IN A NOTE, BY THEIR CODE ON THE FORM ("SPQ 8A", "TDS Section II
  B", "TDS C1"). On the TDS, sections A, B and C sit under Section II, so
  "TDS B", "TDS 2 B" and "TDS Section II B" are one item (2026-12-04: the review
  has written all three).
*/
const CODES_IN_TEXT = /\b(SPQ|TDS|AVID|FHDS|SOLAR|ESD)\b[\s,:(-]*(?:section\s+|item\s+|paragraph\s+|question\s+)?((?:II|2)\s*[A-C]\b|\d{1,2}\s*[A-Z](?:\s*\(\s*\d+\s*\))?(?![a-z])|[A-C]\s*\d{1,2}\b|[A-C]\b)/gi;
function canonItem(form, item) {
  const f = String(form || '').trim().toUpperCase();
  let c = itemCode(f, item);
  if (f === 'TDS') c = c.replace(/^(?:ii|2)?([abc])$/, 'ii$1');
  return c;
}
function citedItems(text) {
  const out = [];
  let m;
  CODES_IN_TEXT.lastIndex = 0;
  while ((m = CODES_IN_TEXT.exec(String(text || '')))) out.push({ form: m[1].toUpperCase(), code: canonItem(m[1], m[2]) });
  return out;
}

/*
  PAIRS NEVER ASKED AGAINST EACH OTHER (Megan's decisions, with her words;
  made general 2026-12-04, group 2). A note that one item disagrees with the
  other is never asked, whichever way round it is written.
*/
const PAIRS_NEVER_ASKED = [
  // The same question (defects in the systems and components): a defect disclosed on either is disclosed.
  { a: ['SPQ', '8A'], b: ['TDS', 'II B'], said: 'a bit too nit picky (2026-10-12)' },
  // Different questions: C1 is a hazard on the property now, 10B any mold past or present (a remediated past mold issue makes 10B Yes and C1 No).
  { a: ['TDS', 'C1'], b: ['SPQ', '10B'], said: 'I dont agree (2026-10-22)' },
  // Different questions: 6J asks whether NON-COMPLIANT fixtures exist; a TDS II A box left unchecked (Water-Conserving
  // Plumbing Fixtures) says nothing about compliance. Never asked, never on the glance list. bWhole: any II A box.
  { a: ['SPQ', '6J'], b: ['TDS', 'II A'], bWhole: true, said: 'dont ask and dont put it in needs attention (2026-12-11)' },
];
function pairNeverAsked(f) {
  if (!f) return false;
  const own = { form: String(f.form || '').trim().toUpperCase(), code: canonItem(f.form, f.item) };
  const cited = citedItems(`${f.other_form || ''} ${f.source || ''} ${f.reason || ''}`);
  // whole: the pair names a whole TDS section (II A), so any box in it ("II A Water-Conserving Plumbing Fixtures") matches.
  const is = (x, [form, item], whole) => x.form === form && (x.code === canonItem(form, item) || (whole && x.code.startsWith(canonItem(form, item))));
  return PAIRS_NEVER_ASKED.some((p) => (is(own, p.a, p.aWhole) && cited.some((c) => is(c, p.b, p.bWhole))) || (is(own, p.b, p.bWhole) && cited.some((c) => is(c, p.a, p.aWhole))));
}

module.exports = { PAIRS_NEVER_ASKED, pairNeverAsked, citedItems, ITEM_SUBJECTS, offItsSubject, keptToItsSubject, fhdsSection2BeyondAMark, FOLLOW_UP_ONLY_IF_YES, followUpNotOwed, subMarkedNo, EVERY_BUYER_GETS, restsOnlyOnEveryBuyerForm, uncheckedTdsBoxIsAnAnswer };
