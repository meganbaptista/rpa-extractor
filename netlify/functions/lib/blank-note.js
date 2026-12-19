// netlify/functions/lib/blank-note.js
//
// "BLANK" WITH A NOTE AFTER IT IS STILL BLANK. The audit is asked to copy each
// field literally or write BLANK, and sometimes explains itself: "BLANK
// (printed-name field is blank; the seller is named elsewhere as ...)". The
// checks read that sentence as the field's contents (2026-12-18: three counters
// were flagged as naming a different seller than an RPA whose seller line was
// simply empty).
//
// Only the word itself, alone or followed by a bracket, dash, colon, semicolon
// or period. A party really called Blank ("Blank Family Trust", "Blank, Pat")
// is a name.

'use strict';

const NOTED = /^\s*[\[(]?\s*blank\s*(?:$|[\])(\[:;.–—]|-\s)/i;

const saysBlank = (v) => NOTED.test(String(v == null ? '' : v));

module.exports = { saysBlank };
