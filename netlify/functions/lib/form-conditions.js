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
  const at = why.toLowerCase().indexOf(head.toLowerCase());
  if (at < 0) return false;
  const after = why.slice(at, at + 160);
  // THIS box checked (its detail is what is blank): still asked.
  if (/^\S+(?:\s+\S+){0,4}?\s+(?:box\s+)?(?:is|was)\s+(?:checked|marked)\b/i.test(after)) return false;
  // THIS box the blank one.
  return /\b(?:left\s+blank|is\s+blank|are\s+blank|not\s+checked|unchecked|is\s+not\s+marked|are\s+not\s+marked)\b/i.test(after);
}

/*
  PAIRS MEGAN DECIDED ARE NOT WORTH ASKING (firm policy, not form law: another
  TC could decide differently). A flag on ITEM that rests on AGAINST (named by
  its item code in the reason) is never asked. One line per decision, with her
  words; matched by item code, never by a word in the note.
*/
const NOT_WORTH_ASKING = [
  // FHDS 2C(3) read against 2B(6)'s gutter covers (Megan, 2026-11-24: "not worth asking").
  { form: 'FHDS', item: '2C(3)', against: '2B(6)', said: 'not worth asking (2026-11-24)' },
];
const codeInText = (code, text) => {
  const m = /^(\d+)([A-Z])\((\d+)\)$/i.exec(String(code || '').replace(/\s+/g, ''));
  const rx = m ? `\\b${m[1]}\\s*${m[2]}\\s*\\(\\s*${m[3]}\\s*\\)` : `\\b${String(code).replace(/[()]/g, '\\$&')}\\b`;
  return new RegExp(rx, 'i').test(String(text || ''));
};
function notWorthAsking(f) {
  if (!f) return false;
  const code = itemCode(f.form, f.item);
  return NOT_WORTH_ASKING.some((r) => String(r.form).toUpperCase() === String(f.form || '').trim().toUpperCase()
    && itemCode(r.form, r.item) === code && codeInText(r.against, `${f.reason || ''} ${f.other_form || ''}`));
}

module.exports = { NOT_WORTH_ASKING, notWorthAsking, FOLLOW_UP_ONLY_IF_YES, followUpNotOwed, subMarkedNo, EVERY_BUYER_GETS, restsOnlyOnEveryBuyerForm, uncheckedTdsBoxIsAnAnswer };
