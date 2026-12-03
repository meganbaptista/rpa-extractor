// netlify/functions/lib/learn-example.js
//
// EXAMPLE DATA for a sample of the weekly review (Megan, 2026-12-03: "clearly
// labeled example data showing one rule candidate with its condition and 'seen
// on 3 deals'"). Made-up deals on made-up streets, never a real deal, address
// or person. Used only by the sample function and the check.

const now = Date.now();
const DAY = 86400000;
const yesNoExplanation = { issue: 'yes_no_explanation', scan: false, reads: '2/2', document: '', reason: 'marked Yes with no explanation on the form' };
const c = (id, deal, type, code, bucket, draftText, extra = {}) => ({
  id: `example-${id}`, jobId: `example-${deal}`, deal: `${deal} (EXAMPLE)`, type, code, bucket, draftText,
  sentText: '', status: 'pending', backfilled: false, hasAddendum: true, facts: yesNoExplanation, kind: 'decision', ...extra,
});

const EXAMPLE_CORRECTIONS = [
  // One candidate: SPQ 7C, marked Yes with no explanation, addendum in the package, both reads agree, removed on 3 deals.
  c('a1', '100 Example Ave', 'DELETED', 'SPQ 7C', 'must ask', 'SPQ 7C: marked Yes with no explanation on the form.'),
  c('a2', '200 Sample St', 'DELETED', 'SPQ 7C', 'must ask', 'SPQ 7C: marked Yes with no explanation on the form.'),
  c('a3', '300 Demo Rd', 'DELETED', 'SPQ 7C', 'must ask', 'SPQ 7C: marked Yes with no explanation on the form.'),
  // One deal only: never a rule, it becomes that deal's own test.
  c('b1', '300 Demo Rd', 'DELETED', 'SPQ 7D', 'must ask', 'SPQ 7D: painting in the past 12 months is marked Yes with no details.'),
  // The same code on 3 deals but in DIFFERENT situations (scan vs typed): no candidate.
  c('c1', '100 Example Ave', 'DELETED', 'SPQ 13E', 'must ask', 'SPQ 13E: marked Yes.', { facts: { ...yesNoExplanation, scan: true } }),
  c('c2', '200 Sample St', 'DELETED', 'SPQ 13E', 'must ask', 'SPQ 13E: marked Yes.'),
  c('c3', '400 Placeholder Ln', 'DELETED', 'SPQ 13E', 'must ask', 'SPQ 13E: marked Yes.', { hasAddendum: false }),
  // A reading miss: saved only.
  c('d1', '400 Placeholder Ln', 'DELETED', 'SPQ 7B', 'must ask', "SPQ 7B: 'See attached', but no attachment is in the package.", { kind: 'reading miss' }),
];

const EXAMPLE_COUNTS = [
  { at: now - 12 * DAY, deal: '500 Example Ave (EXAMPLE)', n: 9, writer: 'writer' },
  { at: now - 9 * DAY, deal: '600 Sample St (EXAMPLE)', n: 7, writer: 'backup' },
  { at: now - 5 * DAY, deal: '100 Example Ave (EXAMPLE)', n: 6, writer: 'writer' },
  { at: now - 3 * DAY, deal: '300 Demo Rd (EXAMPLE)', n: 5, writer: 'writer' },
  { at: now - 1 * DAY, deal: '400 Placeholder Ln (EXAMPLE)', n: 4, writer: 'writer' },
];

module.exports = { EXAMPLE_CORRECTIONS, EXAMPLE_COUNTS };
