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

module.exports = { FOLLOW_UP_ONLY_IF_YES, followUpNotOwed, subMarkedNo };
