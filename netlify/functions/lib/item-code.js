// netlify/functions/lib/item-code.js
//
// ONE QUESTION, ONE KEY, BY THE FORM'S OWN ITEM CODE (Megan, 2026-12-03: "Match
// names by the form's real item code, not a list of names from past deals").
// The item as printed: a leading "Section", "Paragraph", "Item", "Question" or
// "Line" word and the form's own code repeated in front are dropped, and case,
// spaces and punctuation (other than the parentheses of "2C(4)") do not count.
// "Section 2" / "2" and "II A, 220 Volt Wiring" / "II A 220 Volt Wiring" are one
// item; "seller signature" and "V" stay two. Shared by the review's two-read
// merge (disclosure-intake-check-background) and the form rules (form-conditions).

function itemCode(form, item) {
  const formCode = String(form || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  let t = String(item || '').trim().toLowerCase();
  if (formCode) t = t.replace(new RegExp(`^${formCode.split('').join('[\\s.-]*')}\\b[\\s:,-]*`), '');
  t = t.replace(/^(?:section|paragraph|para|item|question|line)\b\.?\s*/, '');
  return t.replace(/[^a-z0-9()]/g, '');
}

module.exports = { itemCode };
