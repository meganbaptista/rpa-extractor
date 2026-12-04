// netlify/functions/lib/candidate-rules.js
//
// ROUTING RULES BEING TRIED, NOT LIVE. Only the classifier model test
// (classifier-model-test*.js) reads this file; the router never does. A rule
// here changes nothing in Gmail until it is moved into routing-config.js.
//
// Each candidate ADDS text to named roster entries' `handles` (the rulebook the
// classifier reads). `mustInclude` lists messages always put in the test sample,
// usually the ones that showed the problem, with who really took them.

const cfg = require('./routing-config');

const CANDIDATES = {
  'counter-offers-allana': {
    title: 'Counter offers and the offer as signed -> Allana; changes after acceptance stay Jill',
    // Megan, 2026-12-04: "too much mail lands in Needs Attention". In the 30 days
    // to 12-04, of the Needs Attention emails a person later took by hand, every
    // Jill-guess that went to Allana was a counter offer or the unsigned RPA:
    // 3452 E Quintessa (BCO1 missing the buyer's signature), Reche Rd (SCO 1
    // with the added buyer's signature, read by the classifier as an escrow
    // instruction), Counter Offer to Andrew Zeiser (SMCO), 5710 Vineland (seller-
    // signed RPA to be executed), Maywood (SCO1 needs the buyer). The rulebook
    // never mentioned counter offers, so they were filed as "contract-side
    // amendments", which is Jill's lane.
    roster: {
      Allana: ' COUNTER OFFERS AND THE OFFER AS SIGNED: the contract as it is FORMED, up to '
        + 'acceptance, is Allana\'s. That covers counter offers of every kind (SCO = Seller '
        + 'Counter Offer, BCO = Buyer Counter Offer, SMCO = Seller Multiple Counter Offer, MCO, '
        + '"Counter Offer #1", "Completed: Counter Offer ...") being sent, returned, or missing a '
        + 'signature or initials, and a request to get the RPA or a counter signed or fully '
        + 'executed (e.g. "SCO1 needs the buyer", "please have the seller sign the RPA"). This holds '
        + 'when an escrow officer is the one asking. "SCO" here is a COUNTER OFFER, never an escrow '
        + 'instruction. A CHANGE to the contract AFTER acceptance (an addendum, amendment, AOAA / '
        + 'vesting, RR, contingency removal, ETA, price or credit change, cancellation) is NOT '
        + 'Allana\'s: it stays Jill\'s, even on a thread that began with counters. When one email '
        + 'carries both, the after-acceptance change decides: Jill.',
      Jill: ' NOT JILL\'S: counter offers (SCO / BCO / SMCO / MCO) and getting the original RPA or '
        + 'a counter signed or executed. That is the contract being FORMED -> Allana. Jill owns '
        + 'changes made AFTER acceptance.',
    },
    filter: 'jill-allana',
    // Message -> who really took it (their label was added by hand afterwards).
    // Always in the sample, and scored on the page.
    mustInclude: {
      '1a1a81dbe8fcd90e': 'Allana', '1a1a939cfa9055f2': 'Allana', '1a1d21477fb3a34a': 'Allana',
      '1a1d244117d5c7af': 'Allana', '1a1d5df90d1fb3ea': 'Allana',
      // Jill took these; they must NOT move to Allana.
      '1a1a8a68983ef2b8': 'Jill', '1a1acebb5a2f425f': 'Jill', '1a1c856570309883': 'Jill',
      '1a1cbdf479823336': 'Jill', '1a1e563286b6278c': 'Jill', '1a1eb832fc091be8': 'Jill',
      '1a1ef8f4fdaa5808': 'Jill', '1a1f05fdb9b74ff9': 'Jill', '1a1f14e70730bce2': 'Jill',
      '1a20aa85784e9d44': 'Jill', '1a22d5f62c24da63': 'Jill', '1a238497767f0efd': 'Jill',
      '1a1ea6e4044396a5': 'Jill',
    },
  },
};

/** A copy of the live roster with the candidate's text added; unknown id -> the live roster. */
function rosterWith(id) {
  const c = CANDIDATES[id];
  if (!c) return cfg.ROSTER;
  return cfg.ROSTER.map((p) => (c.roster[p.name] ? { ...p, handles: p.handles + c.roster[p.name] } : p));
}

// Emails the sample is drawn from, by the shadow-log record.
const FILTERS = {
  'jill-allana': (r) => /^(Jill|Allana)$/.test(String((r.classifier && r.classifier.assignee) || ''))
    || /\b(counter|SCO|BCO|SMCO|MCO|RPA|purchase agreement|purchase contract)\b/i.test(String(r.subject || '')),
};

module.exports = { CANDIDATES, FILTERS, rosterWith };
