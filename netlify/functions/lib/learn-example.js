// netlify/functions/lib/learn-example.js
//
// EXAMPLE DATA for a sample of the weekly review (Megan, 2026-12-03: "Show a
// sample with 3 items, using clearly labeled example data"). Made-up deals on
// made-up streets, never a real deal, address or person. Used only by the
// sample function and the check.

const now = Date.now();
const DAY = 86400000;
const c = (id, deal, type, code, bucket, draftText, sentText = '') => ({ id: `example-${id}`, jobId: `example-${deal}`, deal: `${deal} (EXAMPLE)`, type, code, bucket, draftText, sentText, status: 'pending', backfilled: false });

const EXAMPLE_CORRECTIONS = [
  c('a1', '100 Example Ave', 'DELETED', 'SPQ 7B', 'must ask', "SPQ 7B: the item 7 explanation reads only 'See attached', but no attachment is in the package."),
  c('a2', '200 Sample St', 'DELETED', 'SPQ 7B', 'must ask', "SPQ 7B: the item 7 explanation reads only 'See attached', but no attachment is in the package."),
  c('b1', '100 Example Ave', 'ADDED', 'TDS C7', 'glance', '', 'TDS C7 is marked No but the addendum discloses a landslide on the rear hillside.'),
  c('c1', '300 Demo Rd', 'DELETED', 'SPQ 7D', 'must ask', 'SPQ 7D: painting in the past 12 months is marked Yes with no details.'),
  c('d1', '300 Demo Rd', 'ADDED', 'FHDS 3C(2)', 'glance', '', '3C(2): checkmark to be removed as there is no local ordinance.'),
  c('e1', '400 Placeholder Ln', 'DELETED', 'SPQ 13E', 'must ask', 'SPQ 13E: marked Yes with no explanation.'),
];

const EXAMPLE_COUNTS = [
  { at: now - 12 * DAY, deal: '500 Example Ave (EXAMPLE)', n: 9, writer: 'writer' },
  { at: now - 9 * DAY, deal: '600 Sample St (EXAMPLE)', n: 7, writer: 'backup' },
  { at: now - 5 * DAY, deal: '100 Example Ave (EXAMPLE)', n: 6, writer: 'writer' },
  { at: now - 3 * DAY, deal: '300 Demo Rd (EXAMPLE)', n: 5, writer: 'writer' },
  { at: now - 1 * DAY, deal: '400 Placeholder Ln (EXAMPLE)', n: 4, writer: 'writer' },
];

module.exports = { EXAMPLE_CORRECTIONS, EXAMPLE_COUNTS };
