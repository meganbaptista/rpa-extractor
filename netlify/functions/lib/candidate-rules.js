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

  'close-date-jill-belle': {
    title: 'An email that moves the close date gets Jill AND Belle (two labels)',
    // Megan, 2026-12-10: "Jill keeps the paperwork (ETAs, amendments, and escrow or
    // lender notes with a new close date) through to the finish, but Belle updates
    // the close date in Process Street. So any email that moves a close date should
    // also reach Belle. Don't add a new label." The router already applies both
    // labels of a PAIRS answer; PAIRS is empty today, so this adds the first one.
    pairs: [{
      name: 'Jill+Belle',
      members: ['Jill', 'Belle'],
      when: 'The email MOVES THE CLOSE DATE: an ETA, close date extension or close-date '
        + 'amendment (sent, returned, signed or completed), or an escrow officer or lender '
        + 'saying closing will now be on a different date. Jill keeps the paperwork; Belle '
        + 'updates the close date in Process Street. NOT for an email that only states or '
        + 'confirms the close date already set (Belle alone), and NOT for a contingency, '
        + 'inspection or loan-contingency extension that leaves the close date alone (Jill alone).',
    }],
    // Exact text changes to the live rulebook (roster handles and notes), so the
    // test runs the same words that would go live.
    edits: [
      ['closing audit response with a changed close date)',
        'closing audit response confirming the close date)'],
      ['NOT BELLE\'S: an ETA, close date extension or amendment that MOVES the close date is '
        + 'Jill\'s (Megan, 2026-12-04).',
        'An email that MOVES the close date (an ETA, a close date extension or amendment, or an '
        + 'escrow or lender note giving a new close date) is Jill+Belle: Jill keeps the paperwork, '
        + 'Belle updates the date (Megan, 2026-12-10).'],
      ['including an ETA or amendment that moves the close date.',
        'including an ETA or amendment that moves the close date (that email also reaches Belle: '
        + 'Jill+Belle).'],
      ['An ETA or amendment that MOVES THE CLOSE DATE is Jill\'s too; Belle keeps emails that only '
        + 'STATE or CONFIRM a closing date',
        'An email that MOVES THE CLOSE DATE (an ETA, a close date extension or amendment, or an '
        + 'escrow or lender note giving a new close date) is Jill+Belle: Jill keeps the paperwork, '
        + 'Belle updates the date in Process Street. Belle alone keeps emails that only STATE or '
        + 'CONFIRM a closing date'],
      ['an extension or change of a contingency, inspection or deadline (-> Jill, see the deadline note)',
        'an extension or change of a contingency, inspection or deadline (-> Jill, see the deadline '
        + 'note), a new close date (-> Jill+Belle)'],
    ],
    // Not just close-date mail: 1 in 5 of everything else too, to catch the pair
    // being used to hedge.
    filter: 'close-date-plus',
    mustInclude: {
      // Moves the close date: both.
      '1a2439c0dba3f6f2': 'Jill+Belle', // escrow: lender pushing closing to 12/11
      '1a253123a897632f': 'Jill+Belle', // ETA for COE to 12/16
      '1a2531f10855d845': 'Jill+Belle', // request to extend COE to Dec 17
      '1a257a5cd8541451': 'Jill+Belle', // completed Close Date Extension
      '1a25765157ef2814': 'Jill+Belle', // asks us to prepare an ETA moving COE
      '1a25cfb8fe99026f': 'Jill+Belle', // escrow: will not record, now early next week
      '1a25d3930163dfa0': 'Jill+Belle', // push out the closing date, "on or before"
      // Other deadlines, close date unchanged: Jill alone.
      '1a2583189cbebfcc': 'Jill', // completed Loan Contingency Extension
      '1a25b79f25f25303': 'Jill', // completed Contingency Extension
      '1a252a789ee4c84f': 'Jill', // contingency removal reminder
      '1a2529fe2450d7f8': 'Jill', // RRRR#1
      // Close date only confirmed / closed: Belle alone.
      '1a25821316031dc8': 'Belle', // ESCROW CLOSED
      // Loan updates with no date change: still cleared.
      '1a25144a8decfd6b': 'NO_TAG', // appraisal is in
      '1a25173b32c255e2': 'NO_TAG', // clear to close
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

/**
 * Apply a candidate's exact `edits` ([find, replace] pairs) to a list of strings.
 * Every find must match exactly once across the list, or this throws: a rule
 * test must never quietly run without the change it claims to test.
 */
function applyEdits(texts, edits, used) {
  return texts.map((t) => edits.reduce((acc, [find, repl], i) => {
    if (!acc.includes(find)) return acc;
    used[i] = (used[i] || 0) + 1;
    return acc.split(find).join(repl);
  }, t));
}

/** The classify() options for a candidate: roster, notes, no-tag rules and pairs with its changes. */
function rulebookFor(id) {
  const c = CANDIDATES[id] || {};
  const edits = c.edits || [];
  const used = {};
  const roster = rosterWith(id);
  const handles = applyEdits(roster.map((p) => p.handles), edits, used);
  const out = {
    roster: roster.map((p, i) => (handles[i] === p.handles ? p : { ...p, handles: handles[i] })),
    notes: applyEdits([...cfg.ROUTING_NOTES, ...(c.notes || [])], edits, used),
    noTagRules: applyEdits([...cfg.NO_TAG_RULES, ...(c.noTag || [])], edits, used),
    pairs: [...cfg.PAIRS, ...(c.pairs || [])],
  };
  edits.forEach(([find], i) => {
    if (used[i] !== 1) throw new Error(`candidate ${id}: edit ${i + 1} matched ${used[i] || 0} times, not once: "${find.slice(0, 60)}"`);
  });
  return out;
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
  'close-date-plus': (r) => /\b(ETA|extension|extend|close date|COE|close of escrow|closing|push(ed)?|postpon)/i
    .test(`${r.subject || ''} ${(r.classifier && r.classifier.reason) || ''}`) || oneIn(r.messageId, 5),
  'jill-allana': (r) => /^(Jill|Allana)$/.test(String((r.classifier && r.classifier.assignee) || ''))
    || /\b(counter|SCO|BCO|SMCO|MCO|RPA|purchase agreement|purchase contract)\b/i.test(String(r.subject || '')),
};

module.exports = { CANDIDATES, FILTERS, rosterWith, rulebookFor };
