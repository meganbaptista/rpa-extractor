// netlify/functions/lib/form-printing.js
//
// WHICH PRINTING OF A FORM WE RECEIVED, and when an older one is asked about
// (Megan, 2026-12-17).
//
// 1. A NEW REVISION GETS UNTIL THE FIRST OF THE NEXT MONTH. C.A.R. released its
//    12/26 forms in December 2026, and other agents' form libraries do not all
//    update on the same day. Until the first day of the month after a current
//    revision's own month, a form older than it is a note for the team
//    ("Needs a human glance"), not an ask to the listing agent. From then on it
//    is asked as before.
//
// 2. THE SPQ'S DECEMBER 2026 REPRINT kept "Revised 6/26", so its footer cannot
//    tell it from the earlier 6/26. Its new content is "If yes, how many HOAs
//    are there?" under 14B. Megan: an older printing is accepted, EXCEPT when
//    14B is Yes, where the property has an HOA and the count belongs on the
//    signed SPQ: then the current SPQ is asked for (her line, word for word).

/** "6/26", "12/26", "10/2024" -> { year, month }, or null. */
function parseRevision(s) {
  const m = String(s || '').match(/(\d{1,2})\s*\/\s*(\d{2,4})/);
  if (!m) return null;
  const month = parseInt(m[1], 10);
  let year = parseInt(m[2], 10);
  if (year < 100) year += 2000;
  if (month < 1 || month > 12) return null;
  return { year, month };
}

/** The first day of the month after this revision's month (local time). */
function graceEnds(revision) {
  const r = parseRevision(revision);
  return r ? new Date(r.year, r.month, 1) : null; // Date months are 0-based, so `month` is already the next one
}

/** Split outdated forms ({ name, received, current }) into those asked now and those noted for the team. */
function splitOutdated(outdated, now = new Date()) {
  const ask = [];
  const note = [];
  for (const o of outdated || []) {
    const end = graceEnds(o.current);
    if (end && now < end) note.push(o);
    else ask.push(o);
  }
  return { ask, note };
}

/** The SPQ reprint the 14B rule waits on: December 2026. */
const SPQ_REPRINT = '12/26';

const SPQ_UPDATED_LINE = 'SPQ: Could the seller complete the current SPQ? The version received doesn\'t include the "how many HOAs" question under 14B, and the property has an HOA.';

/**
 * keyAnswers   the review's spq_printing ('dec-2026' | 'earlier' | 'na') and spq_14b ('yes' | 'no' | 'blank' | 'na')
 * Returns { asks: [flag], glance: [{ item, why }] }.
 */
function spqPrintingDecision(keyAnswers, now = new Date()) {
  const out = { asks: [], glance: [] };
  const printing = String((keyAnswers && keyAnswers.spq_printing) || 'na').toLowerCase();
  const b14 = String((keyAnswers && keyAnswers.spq_14b) || 'na').toLowerCase();
  if (printing !== 'earlier' || b14 !== 'yes') return out;
  const end = graceEnds(SPQ_REPRINT);
  if (end && now < end) {
    out.glance.push({ item: 'SPQ 14B', why: `the SPQ is the printing before C.A.R.'s December 2026 reprint (no "how many HOAs" line) and 14B is Yes; from ${end.toLocaleDateString('en-US')} the current SPQ is asked for, check whether to ask now` });
  } else {
    out.asks.push({ form: 'SPQ', item: '14B', issue: 'unanswered', marked: 'blank', reason: SPQ_UPDATED_LINE, fixed_line: SPQ_UPDATED_LINE });
  }
  return out;
}

module.exports = { splitOutdated, spqPrintingDecision, graceEnds, SPQ_UPDATED_LINE };
