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
  // 'counter-offers-allana' (counter offers -> Allana, deadline changes -> Jill)
  // went LIVE 2026-12-04 after four test runs: its text is now in
  // routing-config.js (Allana, Jill and Belle handles, and the last ROUTING_NOTE).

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
