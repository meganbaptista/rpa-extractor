// netlify/functions/lib/learn-rules.js
//
// RULE CANDIDATES, NEVER FROM ONE DEAL (Megan, 2026-12-03: "approving or
// rejecting an item code from a single deal would overgeneralize, e.g. 7C was
// asked because the addendum was missed on one deal, but would not be wanted
// on another").
//
// A correction is a "decision" (not a reading miss, not a rewording) from a
// draft saved live. Its CONDITION is the situation, taken from the deal's own
// facts: what the finding was (the review's issue), whether the package had an
// addendum, whether the page was a scan and whether both reads agreed, and for
// an added item where Keeva had put it. A candidate exists only when the same
// item code AND the same condition appear on 3 or more different deals; it is
// written as a plain "When X, then Y" sentence. One deal's correction only
// ever becomes that deal's own pinned test (tests/export-learned.js).

const MIN_DEALS = 3;

const ISSUE_WORDS = {
  yes_no_explanation: 'is marked Yes with no explanation on the form',
  unanswered: 'is left unanswered',
  answer_contradicts_package: 'contradicts something else in the package',
  explanation_misplaced: 'is explained on the wrong line',
  explanation_unclear: 'has an explanation that could say more',
  detail_incomplete: 'has its own detail left blank',
  verify_mismatch: 'does not match another form',
  seller_signature_missing: 'is missing the seller\'s signature',
};

/** The situation, from the deal's facts: { key, text } or null when it cannot be stated. */
function conditionOf(c) {
  const f = c.facts || {};
  if (c.type === 'DELETED') {
    if (!f.issue) return null;
    const parts = [ISSUE_WORDS[f.issue] || `was flagged (${f.issue})`];
    parts.push(c.hasAddendum ? 'the package has an addendum' : 'the package has no addendum');
    if (f.scan) parts.push('the page is a scan');
    if (f.reads) parts.push(f.reads.split('/')[0] === f.reads.split('/')[1] ? 'both reads agree' : 'only one read saw it');
    const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
    return { key: `DELETED|${f.issue}|${c.hasAddendum ? 'adm' : 'noadm'}|${f.scan ? 'scan' : 'typed'}|${f.reads && f.reads.split('/')[0] === f.reads.split('/')[1] ? 'agreed' : 'one'}`, text };
  }
  if (c.type === 'ADDED') {
    const where = c.bucket === 'glance' ? 'Keeva puts {code} in Needs a human glance' : c.bucket === 'held back' ? 'Keeva holds {code} back' : c.bucket === 'auto-resolved' ? 'Keeva auto-resolves {code}' : '';
    if (!where) return null;
    const why = /scanned page/i.test(c.why || '') ? ' because the page is a scan' : '';
    return { key: `ADDED|${c.bucket}|${why ? 'scan' : ''}`, text: `${where}${why}` };
  }
  return null;
}

const strip = (code) => code.replace(/^FORM:/, '');

/**
 * The candidates: same code + same condition on MIN_DEALS or more different
 * deals. Each: { key, code, type, when, then, sentence, deals, ids }.
 */
function candidates(corrections, minDeals = MIN_DEALS) {
  const groups = new Map();
  for (const c of corrections) {
    if (c.kind !== 'decision' || c.backfilled || c.code === 'unmatched') continue;
    const cond = conditionOf(c);
    if (!cond) continue;
    const key = `${c.code}|${cond.key}`;
    if (!groups.has(key)) groups.set(key, { key, code: c.code, type: c.type, condition: cond.text, items: [] });
    groups.get(key).items.push(c);
  }
  const out = [];
  for (const g of groups.values()) {
    const deals = [...new Set(g.items.map((c) => c.jobId))];
    if (deals.length < minDeals) continue;
    const when = g.condition.includes('{code}') ? g.condition.replace('{code}', strip(g.code)) : `${strip(g.code)} ${g.condition}`;
    const then = g.type === 'DELETED' ? 'Keeva stops asking it' : 'Keeva asks it in the email';
    out.push({ key: g.key, code: g.code, type: g.type, when, then, sentence: `When ${when}, then ${then}.`, deals: deals.length, ids: g.items.map((c) => c.id) });
  }
  return out.sort((a, b) => b.deals - a.deals);
}

module.exports = { candidates, conditionOf, MIN_DEALS };
