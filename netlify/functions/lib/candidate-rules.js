// netlify/functions/lib/candidate-rules.js
//
// ROUTING RULES BEING TRIED, NOT LIVE. Only the classifier model test
// (classifier-model-test*.js) reads this file; the router never does. A rule
// here changes nothing in Gmail until it is moved into routing-config.js.
//
// Each candidate ADDS to the rulebook the classifier reads: `roster` text goes on
// the end of named people's `handles`, `notes` are extra disambiguation rules,
// `noTag` extra no-action cases. `mustInclude` lists messages always put in the
// test sample, with who really took them.

const cfg = require('./routing-config');

const CANDIDATES = {
  'counter-offers-allana': {
    title: 'Counter offers and the offer as signed -> Allana; changes after acceptance stay Jill; '
      + 'deadline, contingency and close-date changes -> Jill, never cleared',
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
      Allana: ' COUNTER OFFERS AND MISSING SIGNATURES ON THE OFFER: a counter offer of any kind '
        + '(SCO = Seller Counter Offer, BCO = Buyer Counter Offer, SMCO = Seller Multiple Counter '
        + 'Offer, MCO, "Counter Offer #1", "Completed: Counter Offer ...") being sent, returned, or '
        + 'missing a signature or initials, and a request to get the RPA or a counter signed or '
        + 'fully executed (e.g. "SCO1 needs the buyer", "BCO1 is missing the buyer\'s signature", '
        + '"please have the seller sign the RPA"). This holds when an escrow officer is the one '
        + 'asking, including in a reply on a new-escrow thread: the NEWEST message decides. "SCO" '
        + 'here is a COUNTER OFFER, never an escrow instruction. NOT ALLANA\'S, even when counters '
        + 'are mentioned: (1) A NEW ESCROW IS ALWAYS BELLE\'S: opening escrow, the escrow intro, '
        + '"New Escrow", "accepted offer", the fully executed contract and counters being SENT or '
        + 'ATTACHED to open the file, and escrow asking for the fully executed contract to open. '
        + 'An agent SENDING OVER the signed RPA and counters for a deal we do not have open yet '
        + '(the first we hear of it, e.g. "counter, etc.", "here is the offer and counter") is the '
        + 'new file: Belle. Escrow asking us to sign the BROKER pages of the RPA (page 16 / 17, '
        + 'the escrow acknowledgement or real estate brokers section) is opening-package work: '
        + 'Belle. Allana gets it only when something is missing a signature or initials, or a '
        + 'counter is still going back and forth. '
        + '(2) A COPY of the RPA or a counter that is already signed (e.g. "please send the fully '
        + 'executed RPA", "can I get the buyer-signed SCO1") is a document copy: Belle. This is '
        + 'ONLY the RPA and counters: a signed page or copy of an after-acceptance document (a '
        + 'cancellation, addendum, amendment, RR) stays Jill\'s, see (4), even when a lender asks. It is also not a copy '
        + 'request when the signed RPA or counter is sent back on a PURCHASE CONTRACT AUDIT '
        + 'thread: audits are Allana\'s, so that stays Allana. (3) A '
        + 'message that only MENTIONS a counter (e.g. "awaiting the counter offer") and asks our '
        + 'team for nothing does not route to Allana. (4) A CHANGE to the contract AFTER acceptance '
        + '(an addendum, amendment, AOAA / vesting, RR, contingency removal, ETA, price or credit '
        + 'change, cancellation) stays Jill\'s, even on a thread that began with counters, and even '
        + 'when escrow is only asking for a signed page or a copy of it (e.g. "please send the '
        + 'seller-signed page of the cancellation"); when one email carries both, the '
        + 'after-acceptance change decides: Jill.',
      Belle: ' NOT BELLE\'S: an ETA, close date extension or amendment that MOVES the close date '
        + 'is Jill\'s (Megan, 2026-12-04). Belle keeps emails that only state or confirm a '
        + 'closing date.',
      Jill: ' NOT JILL\'S: counter offers (SCO / BCO / SMCO / MCO) and getting the original RPA or '
        + 'a counter signed or executed. That is the contract being FORMED -> Allana. Jill owns '
        + 'changes made AFTER acceptance.',
    },
    // Megan, 2026-12-04: "never clear an email that extends, postpones or changes a
    // contingency, inspection or deadline, even if it asks nothing of us. Those go
    // to Jill." (1635 N Ogden Dr, an inspection postponement, was cleared.)
    notes: [
      'NEVER CLEAR A DEADLINE CHANGE: an email that EXTENDS, POSTPONES, RESCHEDULES or CHANGES a '
        + 'contingency, an inspection, or any deadline or timeline (e.g. "the inspection is pushed to '
        + 'next week", "we will need more time on the loan contingency", "extensions to follow") goes '
        + 'to JILL, even when it asks nothing of our team and even when it arrives as a loan or '
        + 'status update. This overrides every no-tag rule. Booking a FIRST inspection with no '
        + 'change to any date is still inspection scheduling (no tag). An ETA or amendment that '
        + 'MOVES THE CLOSE DATE is Jill\'s too; Belle keeps emails that only STATE or CONFIRM a '
        + 'closing date ("we close Friday", "we are recorded").',
    ],
    filter: 'jill-allana',
    // Message -> who really took it (their label was added by hand afterwards).
    // Always in the sample, and scored on the page. Megan, 2026-12-04: "BELLE has
    // to take all new escrows"; a later reply on a new-escrow thread that asks to
    // fix a missing signature on a counter or the RPA stays Allana's (Quintessa,
    // Vineland).
    mustInclude: {
      '1a1a81dbe8fcd90e': 'Allana', '1a1a939cfa9055f2': 'Allana', '1a1d21477fb3a34a': 'Allana',
      '1a1d244117d5c7af': 'Allana', '1a1d5df90d1fb3ea': 'Allana',
      // Jill took these; they must NOT move to Allana.
      '1a1a8a68983ef2b8': 'Jill', '1a1acebb5a2f425f': 'Jill', '1a1c856570309883': 'Jill',
      '1a1cbdf479823336': 'Jill', '1a1e563286b6278c': 'Jill', '1a1eb832fc091be8': 'Jill',
      '1a1ef8f4fdaa5808': 'Jill', '1a1f05fdb9b74ff9': 'Jill', '1a1f14e70730bce2': 'Jill',
      '1a20aa85784e9d44': 'Jill', '1a22d5f62c24da63': 'Jill', '1a238497767f0efd': 'Jill',
      '1a1ea6e4044396a5': 'Jill',
      // Must stay Belle: copies of a signed contract / new escrow. Nobody took these
      // by hand; Megan's rule decides them ("BELLE has to take all new escrows").
      // The first run of this rule moved all four to Allana.
      '1a166046ebd546eb': 'Belle', '1a16a1ca3acb5028': 'Belle', '1a17b7ae0fb68a49': 'Belle',
      '1a1a2ae2f0b7eccd': 'Belle',
      // Inspection postponement, cleared in the 12-04 run: must come back Jill.
      '1a1c805f17440d7b': 'Jill',
      // From the third run, 12-04: Megan's answers decide these.
      '1a1d15e5231fdccc': 'Jill', '1a15f5f682b0db56': 'Jill', // ETA / amendment moving COE
      '1a1d1cfda5a51be5': 'Belle', // agent sends counter + RPA, deal not open yet
      '1a1a283492fa909c': 'Belle', // escrow wants the broker page of the RPA signed
      '1a1f9fa98df2de8d': 'Jill', // lender wants a copy of an addendum
    },
  },

  'unsure-topic-owners': {
    title: 'Owners for the recurring UNSURE topics (Megan, 2026-12-04)',
    // In the 30 days to 12-04, 220 emails came back UNSURE ("fits no lane").
    // Megan named an owner for each recurring topic. "Megan for now, will
    // change later" for vendor contacts and utilities.
    roster: {
      Edelyn: ' WHEN WE REPRESENT THE BUYER, these leftovers are Edelyn\'s: a question from a buyer, '
        + 'an agent or anyone on the deal that fits no other lane (e.g. custom disclosure wording, '
        + 'where or what to sign); a request for COPIES of documents from our file that names no '
        + 'specific form; and a LENDER asking us for documents we hold (the purchase agreement, '
        + 'FCAC, advisories, disclosures).',
      Ethan: ' WHEN WE REPRESENT THE SELLER, these leftovers are Ethan\'s: a question from a seller, '
        + 'an agent or anyone on the deal that fits no other lane (e.g. custom disclosure wording, '
        + 'where or what to sign); a request for COPIES of documents from our file that names no '
        + 'specific form; and a LENDER asking us for documents we hold (the purchase agreement, '
        + 'FCAC, advisories, disclosures).',
      Allana: ' SKYSLOPE HELP AND ACCESS: a person asking for help with SkySlope, or for access to a '
        + 'file, portal or transaction system (SkySlope, Glide, Side, a login or invite). Automatic '
        + 'SkySlope checklist-update notices stay Edelyn\'s.',
      Megan: ' VENDOR AND CONTACT REQUESTS: someone asking for a vendor or contact (gardener, '
        + 'stager, handyman, alarm company, a service-provider list). UTILITIES, KEYS AND '
        + 'POSSESSION: utilities transfer, keys, gate cards, garage remotes, move-in or move-out '
        + 'logistics.',
      Jill: ' ENTITY, TRUST AND PROBATE PAPERS that escrow or title asks for (an LLC operating '
        + 'agreement or articles, a certification of trust, a death certificate, a power of '
        + 'attorney, a statement of information for an entity): they go with an AOAA, so Jill.',
    },
    notes: [
      'THE SIDE DECIDES THE LEFTOVERS: a general question, a request for copies of documents that '
        + 'names no form, or a lender asking for documents we hold (purchase agreement, FCAC, '
        + 'advisories) goes to EDELYN when we represent the BUYER and ETHAN when we represent the '
        + 'SELLER. If the side is unknown or the deal is dual, return UNSURE.',
      'DOCUSIGN "Document Delivery Failed" / bounced envelope notices are UNSURE: a human fixes the '
        + 'recipient and re-sends.',
    ],
    noTag: [
      'INSURANCE (homeowner\'s / hazard policy) emails where our team is only COPIED and nobody asks '
        + 'us to do, send or answer anything. If anyone asks our team for something about insurance, '
        + 'it is NOT no-tag.',
      'Wire, payoff and lender back-and-forth among escrow, the lender and the agents that asks '
        + 'nothing of our team. A LENDER asking US for documents we hold (purchase agreement, FCAC, '
        + 'advisories) is NOT no-tag: it routes by side.',
    ],
    filter: 'needs-attention-plus',
    mustInclude: {},
  },
};

/** A copy of the live roster with the candidate's text added; unknown id -> the live roster. */
function rosterWith(id) {
  const c = CANDIDATES[id];
  if (!c || !c.roster) return cfg.ROSTER;
  return cfg.ROSTER.map((p) => (c.roster[p.name] ? { ...p, handles: p.handles + c.roster[p.name] } : p));
}

/** The classify() options for a candidate: roster, notes and no-tag rules with its additions. */
function rulebookFor(id) {
  const c = CANDIDATES[id] || {};
  return {
    roster: rosterWith(id),
    notes: [...cfg.ROUTING_NOTES, ...(c.notes || [])],
    noTagRules: [...cfg.NO_TAG_RULES, ...(c.noTag || [])],
  };
}

// Emails the sample is drawn from, by the shadow-log record.
// Deterministic "1 in 3" of the confident ones, by message id, so the rule's
// effect on mail that routes fine today is measured too.
const oneIn = (id, k) => parseInt(String(id || '0').slice(-4), 16) % k === 0;
const FILTERS = {
  'needs-attention-plus': (r) => {
    const c = r.classifier || {};
    const na = c.assignee === 'UNSURE' || Number(c.confidence) < cfg.CLASSIFIER.confidenceThreshold;
    return na || oneIn(r.messageId, 3);
  },
  'jill-allana': (r) => /^(Jill|Allana)$/.test(String((r.classifier && r.classifier.assignee) || ''))
    || /\b(counter|SCO|BCO|SMCO|MCO|RPA|purchase agreement|purchase contract)\b/i.test(String(r.subject || '')),
};

module.exports = { CANDIDATES, FILTERS, rosterWith, rulebookFor };
