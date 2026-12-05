// netlify/functions/lib/routing-config.js
//
// ============================================================================
// Email Router — CONFIGURATION AS DATA (see EMAIL-ROUTER-SPEC.md).
// ============================================================================
// The ONE place to edit routing behavior. No Airtable, no code changes. This
// encodes the team's "EMAIL TAGGING NOTES" rulebook (how Belle was trained to
// tag incoming mail) as data the person-classifier renders into its prompt.
// Change a duty, add a person, or fix a rule here and redeploy.
//
// ┌─────────────────────────────────────────────────────────────────────────┐
// │ MEGAN — CONFIRM the two ◀── CONFIRM items, and RESOLVE the ◀── CONFLICT   │
// │ notes (the source doc disagreed with itself in these spots).             │
// └─────────────────────────────────────────────────────────────────────────┘
// ============================================================================

// ---------------------------------------------------------------------------
// TENANT — the mailbox this config governs; must match GMAIL_IMPERSONATE_SUBJECT.
// ---------------------------------------------------------------------------
const TENANT = {
  key: 'mtc',
  mailbox: 'megan@mytcconcierge.com',
};

// ---------------------------------------------------------------------------
// LABELS the router reads/writes. Must match Gmail EXACTLY (case aside), because
// person labels are auto-CREATED if the exact string isn't found — a typo makes
// a new empty label instead of using yours.  ◀── CONFIRM every person label
// string below matches Gmail, especially "JILL✨" (with the sparkle emoji?).
// ---------------------------------------------------------------------------
const LABELS = {
  intake: 'INTAKE - REVIEW',      // the queue the poller scans
  needsAttention: 'Needs Attention', // classifier is UNSURE -> human review
  // Added ON TOP of normal routing when an email's links look like phishing
  // (lib/phishing-check.js). Never deletes or moves the email.
  phishing: '\u26A0\uFE0F Possible phishing - do not click',
  // Was added when lib/inspection-filer.js saved the email's report PDFs into
  // the deal's escrow folder. Turned off 2026-10-19 (Megan); kept so the
  // name is on record if it comes back.
  inspectionFiled: 'Inspection filed to Drive',
};

// ---------------------------------------------------------------------------
// SKIP BEHAVIOR — what the acknowledgment skip gate does on skip=true. Also
// reused for classifier NO_TAG outcomes (per Megan: mark read + drop from queue).
// ---------------------------------------------------------------------------
const SKIP_BEHAVIOR = {
  markRead: true,
  removeFromIntake: true,
  applyPersonLabel: false,
};

// ---------------------------------------------------------------------------
// BRANCH A — deterministic category-label -> person overrides. If a message
// ALREADY carries one of these labels, route straight to the mapped person
// (still gated by the skip gate first). Most routing is NOT deterministic — it
// runs through the classifier — so this stays small. Add entries only for
// labels that ALONE decide the person with no content judgment needed.
// ---------------------------------------------------------------------------
const CATEGORY_ROUTING = {
  // '<GMAIL LABEL ON THE THREAD>': '<GMAIL LABEL TO APPLY>'. A thread carrying the
  // key routes deterministically (Branch A) to the mapped person, bypassing the AI
  // classifier — but the skip gate still runs first, so a plain "thanks/received"
  // on one of these threads is SKIPPED (marked read, no label) and never reaches
  // Needs Attention. Net: these threads can only be cleared or land on the right
  // person; Needs Attention is off the table for them.
  'VP Buyer': 'Edelyn',   // buyer-side final walk-through (VP) -> always Edelyn
  'VP Seller': 'Ethan',   // seller-side final walk-through (VP) -> always Ethan
  // DISCLOSURE sub-labels -> the side's disclosure person, deterministically. The
  // classifier kept side-flipping these when the SUBJECT named the other side (e.g.
  // a buyer-side thread whose subject reads "... Seller Disclosures"), so route by
  // the label, not the AI's guess. Buyer labels -> Edelyn, seller labels -> Ethan.
  // (Match the EXACT Gmail label string, incl. any nested path like "MEGAN/...".)
  'Buyer Disclosures': 'Edelyn',
  'Buyer Signed Disclosures': 'Edelyn',
  'Seller Signed Disclosures': 'Ethan',
  'MEGAN/Seller Disclosures': 'Ethan',
};

// ---------------------------------------------------------------------------
// SIDE TAGS — existing Gmail "sub-labels" that reveal whether we represent the
// BUYER or SELLER on this deal. These are READ-ONLY SIGNALS: the router never
// applies, removes, or touches them — it only reads their presence to decide
// WHICH PERSON to tag. If a side tag is present the side is known for certain;
// if not, the classifier infers side from content. Matched by exact name OR as
// a nested sub-label path suffix (e.g. "Disclosures/Buyer Disclosures").
// ---------------------------------------------------------------------------
const SIDE_TAGS = {
  buyer: ['Buyer Disclosures'],
  // Both seller-side disclosure stages route to Ethan: "MEGAN/Seller Disclosures"
  // is completing disclosures WITH the seller; "Seller Signed Disclosures" is
  // sending the signed disclosures to the buyer's agent. (Nested label paths are
  // matched by exact name or as a "/leaf" suffix.)
  seller: ['Seller Signed Disclosures', 'MEGAN/Seller Disclosures'],
};

// Whom a present side sub-label USUALLY means. Passed to the classifier as a
// STRONG PRIOR (not a hard rule): a Buyer Disclosures label usually -> Edelyn,
// a Seller Signed Disclosures label usually -> Ethan. The AI defers to this
// unless the email content clearly points to someone else. To make it an
// absolute rule instead, move the label into CATEGORY_ROUTING.
const SIDE_TAG_ROUTING = {
  buyer: 'Edelyn',
  seller: 'Ethan',
};

// LABEL HINTS — thread/deal labels that strongly suggest a PERSON (a "usually
// this person" prior fed to the classifier, NOT a hard rule). Distinct from
// SIDE_TAGS (which carry buyer/seller side): these are direct label->person
// signals, e.g. a thread carrying a "Request for Repairs" label -> Jill. The
// classifier follows the hint unless the newest message clearly belongs to
// someone else. Add category labels here as you find them.
const LABEL_HINTS = {
  'Request for Repairs': 'Jill',
};

// ---------------------------------------------------------------------------
// SENDER ROUTING — deterministic "this sender always goes to this person".
// Checked BEFORE the model (a match short-circuits the classifier — no API
// cost). Keys are lowercased email addresses or bare domains.
// ---------------------------------------------------------------------------
const SENDER_ROUTING = {
  'dan@anvilreinc.com': 'Megan',     // "Anything from Dan Smith - Anvil" -> Megan
  'support@planetre.com': 'Lovely',  // resolved 2026-07-15: PlanetRE -> Lovely
};

// ---------------------------------------------------------------------------
// SUBJECT ROUTING — deterministic "this subject ALWAYS means this person",
// regardless of branch, the deal-list side lookup, or a stale side label. For
// subjects whose wording alone fixes the owner with no content judgment needed.
// Checked AFTER the skip gate (a pure "thanks" ack on the thread still clears)
// but BEFORE the deal-list side prior and the classifier — so an address-based
// side guess can't override it. Each entry: { pattern: RegExp, person, note }.
// Keep this small: add only subjects that decide the person on their own.
// ---------------------------------------------------------------------------
const SUBJECT_ROUTING = [
  {
    // DocuSign seller-signing envelope, e.g.
    // "Fwd: Reminder: [Electronic Version] Seller Disclosure Package | 100 Example St…".
    // The seller signing their own disclosure package is ALWAYS the seller-side
    // workflow -> Ethan, even when the deal-list has us on the buyer side (a stale
    // row or a prior transaction on the same property). Per Megan: this subject is
    // Ethan, period.
    pattern: /\[electronic version\]\s*seller disclosure package\s*\|/i,
    person: 'Ethan',
    note: 'DocuSign seller disclosure package (signing) -> seller side',
  },
  {
    // "New Listing 100 Example Blvd LA 90035" — an agent
    // bringing us a new listing. BELLE owns new-listing/new-file intake and
    // sets the file up before it reaches Megan. The classifier kept routing
    // these to Megan because the body asks HER directly ("would you be
    // available to start working with me on this?"), reading it as a
    // new-client/services inquiry. Per Megan: a "New Listing" subject is
    // Belle's first, period.
    //
    // Anchored at the start of the subject (past any Re:/Fwd: prefixes) so a
    // passing mention mid-subject doesn't trigger it, and skipped when the
    // subject is a LEASE/rental listing — Megan owns the whole lease file.
    pattern: /^(?:\s*(?:re|fwd|fw)\s*:\s*)*new listing\b(?!.*\b(?:lease|leases|rental|rent)\b)/i,
    person: 'Belle',
    note: 'New listing intake -> Belle sets up the new file (lease listings excluded)',
  },
];

// ---------------------------------------------------------------------------
// ROSTER — the team + what each person handles. `handles` is the rulebook the
// classifier reads to route Branch B mail; write it concrete. `personLabel` is
// the Gmail label applied (auto-created if missing — match Gmail exactly).
// Compiled from the "EMAIL TAGGING NOTES" doc.
// ---------------------------------------------------------------------------
const ROSTER = [
  {
    name: 'Belle',
    personLabel: 'Belle',
    handles: 'NEW ESCROWS / new files (agent looping in the TC, "adding my TC Megan", '
      + '"attached is the fully executed contract", "accepted offer", "intro to escrow", '
      + '"[address] - acceptance", "new file"). Escrow-officer AGENT opening package or '
      + 'BROKER opening package (escrow instructions/general provisions, EMD, NHD/zone '
      + 'report, prelim/preliminary title report, page 16 of RPA / escrow acknowledgement, '
      + 'commission instructions). AMENDED INSTRUCTIONS of any kind issued/returned by the '
      + 'ESCROW OFFICER — amended escrow instructions, an escrow amendment for a price '
      + 'reduction, and AMENDED COMMISSION INSTRUCTIONS — all route to Belle (escrow-company '
      + 'paperwork returned by the escrow officer). Preliminary title report, natural '
      + 'hazards report, HOA docs (and HOA/9A/city-report updates from escrow), 9A / city '
      + 'report / report of residential property records, retrofit / cert of compliance, '
      + 'grant deed, encrypted messages, "your escrow number is ...". EMD/deposit RECEIVED '
      + '(only when the escrow officer says it was received). Milestone confirmations in '
      + 'the newest message: "we have funded" / "released for recording tomorrow" (funding '
      + 'day), "we are confirmed/recorded/closed" (closing day). Agent/broker CLOSING '
      + 'package and closing documents, closing statement / final closing / final '
      + 'settlement statement, FIRPTA / QS. '
      + 'MLS SOLD copy. Amended/revised commission (the commission amount, from an agent), '
      + 'and commission QUESTIONS or concerns. CDA (commission disbursement authorization) — '
      + 'Belle owns the whole CDA lane: a request to PREPARE, MODIFY, correct or re-issue a '
      + 'CDA, a QUESTION about a CDA, and a request to have an agent reimbursed through the '
      + 'CDA at closing. (A finished CDA merely being delivered as an attachment by '
      + 'commission finance is still NO_TAG — see the no-tag rules.) '
      + 'Any email that STATES or CONFIRMS a specific closing date (e.g. "we can '
      + 'close Friday", "set to close on the 30th", or an escrow '
      + 'closing audit response with a changed close date) — so Belle can verify or update '
      + 'the close date in Process Street. NOT BELLE\'S: an ETA, close date extension or '
      + 'amendment that MOVES the close date is Jill\'s (Megan, 2026-12-04). RLA / residential listing agreement / new listing, listing '
      + 'agreement received. NEW LISTING / NEW DEAL INTAKE is Belle\'s, including an agent '
      + 'ANNOUNCING a new listing or new deal and ASKING WHETHER WE ARE AVAILABLE to take it '
      + 'on / start working with them (e.g. "I have a new listing — would you be available to '
      + 'start working with me on this?", "I have a new one for you"), even when the email is '
      + 'addressed to Megan by name. Belle opens and sets up the new file first, then hands it '
      + 'to Megan — so route it to BELLE, not Megan. '
      + 'THE SELLER DISCLOSURE PACKAGE GOING OUT FOR THE FIRST TIME is Belle\'s too, not '
      + 'Ethan\'s — an agent asking us to GENERATE or SEND disclosures to the sellers, whether '
      + 'or not they supply the sellers\' names and email addresses, and whether the deal is at '
      + '"expecting multiple offers for our listing" or "return them with counter offers" '
      + 'stage. Being handed the seller contacts means the package still needs sending; it does '
      + 'NOT make it Ethan\'s. Belle sets up the file and sends the initial package. '
      + 'Rejected offers. Inspection REPORTS/receipts when a PDF is '
      + 'attached or LINKED (general, termite, HVAC, roof, mold, plumbing, geo, etc.) — '
      + 'EXCEPT when we are on the BUYER side (that is Edelyn, see her lane) or our own SELLER '
      + 'client is the one sending them (that is Ethan, see his lane).',
  },
  {
    name: 'Jill',
    personLabel: 'JILL✨', // ◀── CONFIRM exact Gmail string (emoji?)
    handles: 'Addendum or contingency-release (CR) requests — "agent asking us to send an '
      + 'addendum", "send a contingency release", CAR ADDENDUM requests. ETA (Extension of '
      + 'Time Addendum). A request to OUTLINE or PROVIDE the INSPECTION PERIOD dates and '
      + 'relevant timelines — contingency dates, transaction deadlines / timelines (Jill owns '
      + 'contingency and deadline timelines). Cancellation of escrow / cancellations. Purchase price amendment, '
      + 'purchase price reduction, any change to purchase price or credit. Seller credit '
      + 'addendum. RR / RRRR — request for repairs and seller response to repairs. '
      + 'Contingency removals / releases / CR (including contingency releases delivered to '
      + 'us with an attachment). AOAA, buyer vesting / vesting amendment / assignment (AOAA '
      + 'form). A CAR Purchase Price Amendment form or other CONTRACT-side amendment/addendum '
      + 'requested or sent by an AGENT. (Amended ESCROW INSTRUCTIONS returned by the escrow '
      + 'officer — escrow-company paperwork — go to Belle, not Jill.) RLAS (residential lease '
      + 'AFTER sale / leaseback / rentback), SIP (seller in possession / leaseback / '
      + 'rentback), and IOA (Interim Occupancy Agreement — buyer in possession before close). '
      + 'SIP IS ALWAYS JILL\'S, never Megan\'s lease lane, whatever the thread is called '
      + '(even a "Purchase Contract Audit" or escrow thread that turns to the SIP).'
      // Megan, 2026-12-04, after four rule tests (classifier-model-test page).
      + ' NOT JILL\'S: counter offers (SCO / BCO / SMCO / MCO) and getting the original RPA or '
      + 'a counter signed or executed. That is the contract being FORMED -> Allana. Jill owns '
      + 'changes made AFTER acceptance, including an ETA or amendment that moves the close date.',
  },
  {
    name: 'Ethan',
    personLabel: 'Ethan',
    handles: 'OUR SELLER CLIENT SENDING REPORTS OR RECORDS FOR THE DISCLOSURES: the homeowner '
      + 'themself (usually a personal gmail/hotmail/yahoo address, signing as the owner, often '
      + 'forwarding from their own inbox) sending inspection or remediation reports, repair '
      + 'invoices and receipts, permits / sign-offs, warranties, or photos of completed work. '
      + 'Ethan needs these for the seller\'s disclosures and Receipt for Reports, and would '
      + 'never see them in Belle\'s queue (2402 Alto Cerro, Oct 2026: the seller sent 15 '
      + '"remediation" emails). Applies even when the subject has no address. '
      + 'SELLER-SIDE disclosure and signature work, including the seller\'s Receipt for '
      + 'Reports (RFR) — signing/acknowledging receipt of the completed reports (this is the '
      + 'disclosure-flow "Receipt for Reports", NOT a "Request for Repairs", which is Jill). '
      + 'Home-warranty emails. VP / VOP / '
      + 'final walk-through ATTACHED requesting the SELLER signature. Requesting CAR-form '
      + 'disclosure items for the SELLER to sign (AVID, broker-affiliated disclosures). '
      + 'Someone sending us the package of FULLY EXECUTED disclosures signed by the buyer. '
      + 'Someone sending us disclosures FOR THE SELLER to sign. A client response to a '
      + '"Seller Disclosure Package | [address]" email when we are on the SELLER side '
      + '(their message contains a link for sellers to fill out disclosures). "Completed: '
      + '[Electronic Version] Seller Disclosure Package" from DocuSign — this DocuSign template '
      + 'was renamed to "Seller Package", so "Completed: [Electronic Version] Seller Package | '
      + '[address]" from DocuSign is the SAME seller-disclosure package and also routes to Ethan. '
      + 'SELLER-SIDE document-status questions: confirming what is still outstanding / needed '
      + 'on the SELLER\'s file, whether the seller has signed, or where the seller should '
      + 'find/sign documents (e.g. in DocuSign) — a seller-side file/document audit. (This is '
      + 'NOT a Purchase Contract Audit, which is Allana.) '
      + 'NOT ETHAN\'S: the seller disclosure package GOING OUT for the first time. A request to '
      + 'GENERATE or SEND disclosures to the sellers is new-listing / new-deal intake -> BELLE, '
      + 'EVEN WHEN the agent supplies the sellers\' names and email addresses. Ethan picks it up '
      + 'once it COMES BACK.',
  },
  {
    name: 'Edelyn',
    personLabel: 'Edelyn',
    handles: 'BUYER-SIDE disclosure work. Disclosure PACKAGE for the BUYER to sign (has '
      + 'the seller-signed disclosures attached). Requesting us to SEND CAR form VP / VOP / '
      + 'final walk-through. TC introduction on the OTHER side. Requesting us to get / send '
      + 'CAR-form disclosure items for the BUYER to sign (CAR forms, not escrow documents). '
      + 'Glide link or requesting Glide. Skyslope checklist updates. A client response to a '
      + '"Seller Disclosure Package | [address]" email when we are on the BUYER side (these '
      + 'carry a Buyer Disclosures tag). A shared disclosure / property-info packet delivered '
      + 'via a PORTAL — Disclosures.io, HomeLight, Glide, "shared access to the property '
      + 'packet", a "REVIEW NOW" notification — route to Edelyn (she clicks through, retrieves '
      + 'the PDFs, and decides whether to apply the "Disclosures - AI Review" label). This '
      + 'holds even without a matched deal address; a shared/received packet means we are the '
      + 'buyer side. BUYER-SIDE INSPECTION REPORTS, ALWAYS (Megan, 2026-11-19: "a buyer side '
      + 'inspection report should always go to Edelyn to upload"): when we represent the BUYER, '
      + 'an inspection report / invoice / receipt attached or LINKED (general, termite, sewer, '
      + 'roof, mold, chimney, etc.), whoever sends or forwards it (the inspector, our agent, '
      + 'any agent, e.g. "Fwd: Your Inspection Report"), is Edelyn\'s, not Belle\'s. On a DUAL '
      + 'deal it is Edelyn\'s too (the buyer\'s inspections).',
  },
  {
    name: 'Allana',
    personLabel: 'Allana',
    handles: 'Purchase contract audits. BRBC (Buyer Representation Agreement). ALL '
      + 'pre-qualification / pre-approval / approval letters and PROOF OF FUNDS (POF / '
      + 'prequal) — including a POF/pre-approval package, or a request to forward or send '
      + "the buyer's pre-approval letter and/or proof of funds. \"Completed: "
      + 'Please DocuSign — Missed Initials on Purchase Agreement". '
      // Megan, 2026-12-04, after four rule tests (classifier-model-test page).
      + 'COUNTER OFFERS AND MISSING SIGNATURES ON THE OFFER: a counter offer of any kind '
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
      + 'counter is still going back and forth. (2) A COPY of the RPA or a counter that is '
      + 'already signed (e.g. "please send the fully executed RPA", "can I get the buyer-signed '
      + 'SCO1") is a document copy: Belle. This is ONLY the RPA and counters: a signed page or '
      + 'copy of an after-acceptance document (a cancellation, addendum, amendment, RR) stays '
      + 'Jill\'s, see (4), even when a lender asks. It is also not a copy request when the signed '
      + 'RPA or counter is sent back on a PURCHASE CONTRACT AUDIT thread: audits are Allana\'s, '
      + 'so that stays Allana. (3) A message that only MENTIONS a counter (e.g. "awaiting the '
      + 'counter offer") and asks our team for nothing does not route to Allana. (4) A CHANGE to '
      + 'the contract AFTER acceptance (an addendum, amendment, AOAA / vesting, RR, contingency '
      + 'removal, ETA, price or credit change, cancellation) stays Jill\'s, even on a thread that '
      + 'began with counters, and even when escrow is only asking for a signed page or a copy of '
      + 'it (e.g. "please send the seller-signed page of the cancellation"); when one email '
      + 'carries both, the after-acceptance change decides: Jill.',
  },
  {
    name: 'Megan',
    personLabel: 'Megan',
    handles: 'LEASES — Megan owns the entire lease file. Any thread that is a lease: CAR '
      + 'form "LR" (Residential Lease or month-to-month rental agreement), an RLMM '
      + '(Residential Lease or Month-to-Month) agreement, a subject like "Lease Contract", '
      + 'or a lease agreement attached — but NOT RLAS, SIP or IOA (those are JILL\'s: a leaseback '
      + 'or seller/buyer in possession around a SALE is part of the purchase, not a lease file; '
      + '5987 Sagebrush, Nov 2026, a SIP addendum on a Purchase Contract Audit thread, went to '
      + 'Megan as a "lease" by mistake). Because Megan owns the '
      + 'whole lease file, route EVERY message in a lease thread to her, including questions '
      + 'about compensation, payment, timing, or entity financials on that lease. '
      + 'Phone-call requests to Megan directly. Agent asking to send '
      + 'out a Notice to Perform, or asking for a Notice to Perform / NTB draft. '
      + 'Modification of Terms (MT / MOT). Referrals / W9 for referral. Anything from Dan '
      + 'Smith HIMSELF (dan@anvilreinc.com) - only Dan, NOT the rest of Anvil: other Anvil '
      + 'agents (anyone else @anvilreinc.com, e.g. Janelle Coll, James Granat, Iain '
      + 'Phillips, Hector Chavez) route by WHAT the email is about, like any other agent '
      + '(Megan, Nov 2026: "way too many random labels"). Emails from Zapier. Broker Complete File — a '
      + 'reply with a question/comment/concern after we sent their broker complete file. '
      + 'Requests for an MT-BR or '
      + 'MT-LA. Inquiries about our SERVICES from someone NOT bringing a specific deal — a '
      + 'cold/new contact asking what we do, our pricing, or whether we have capacity in '
      + 'general. This does NOT include an agent who has an actual new listing or new deal in '
      + 'hand and asks if we can start on it: that is new-file intake -> BELLE. TC check / '
      + 'TC fee / Megan check / where to send the check or commission. A QUESTION about '
      + 'escrow due dates (a plain confirmation of due dates is NO TAG). '
      + 'An agent, TC, escrow/title officer, or other industry contact ANNOUNCING a new brokerage / '
      + 'new company / new role / new contact info (a "guess who\'s back" / "I landed at [company]" / '
      + '"my new email is" note) -> Megan (relationship / contact update, so we log where they went).',
  },
  {
    name: 'Lovely',
    personLabel: 'Lovely',
    handles: 'Emails from support@planetre.com.',
  },
];

// ---------------------------------------------------------------------------
// PAIRS — the ONLY cases where one email gets TWO person labels, because two
// people genuinely must both act. Deliberately a short, closed list of named
// situations rather than a general "pick N people" capability: if the model
// were free to name any two, it would pair whenever it was torn, and hedging
// would quietly replace UNSURE. Each entry is one discrete choice the model
// can make, and only for the case in `when`.
//
//   name    — the enum value the classifier returns (also what the ledger shows).
//   members — ROSTER names; ALL must resolve or the email falls to Needs
//             Attention rather than being half-labeled (see person-classifier).
//   when    — the situation, written concrete. Rendered into the prompt.
//
// To retire a pair: delete its entry. Nothing else references it.
// ---------------------------------------------------------------------------
// Currently EMPTY, on purpose. The only entry was Belle+Megan for agent
// reimbursements at closing, which existed solely because the two halves had
// different owners: Belle the escrow-side instruction that moves the money,
// Megan the CDA it flows through. Megan handed the whole CDA lane to Belle, so
// Belle now owns both halves and there is nothing left to bridge — reimbursement
// is Belle alone (see the AGENT REIMBURSEMENT rule in the guidance below).
//
// An empty list is a supported state: person-classifier renders no pair options,
// so every email gets exactly one person label. To add a pair later, append an
// entry with { name, members, when } — nothing else needs to change.
const PAIRS = [];

// ---------------------------------------------------------------------------
// NO-TAG CONTENT RULES — real (non-acknowledgment) emails that get NO person
// label. Per Megan these are cleared like a skip (mark read + drop from intake).
// The classifier returns assignee = NO_TAG when the newest message matches one.
// ---------------------------------------------------------------------------
const NO_TAG_RULES = [
  'MLS LISTING MAINTENANCE that is the listing AGENT\'s job, not ours: removing or editing MLS photos, closing out / withdrawing the MLS listing, updating the MLS with agent names. Our team does not do MLS upkeep, so even a direct "can you take care of this?" request is NO_TAG. (This is DIFFERENT from receiving an "MLS SOLD" copy, which IS Belle.)',
  'LENDER LOAN-STATUS / loan-progress updates with no ask of our team: underwriting submitted, loan approved, conditions issued or cleared, appraisal ordered/received/progress, "loan update". Per Megan (2026-10-09) "loan status, not really anything". EXCEPTIONS: if it states or changes a specific closing date -> Belle (close-date rule); if it directly asks our team to do or send something -> route by who owns that ask.',
  'SELLER opening package or BUYER opening package (NOT the agent/broker opening package) once escrow is open and the email says "SELLER OPENING" / "BUYER OPENING".',
  '"Loan docs are in / have arrived."',
  'Buyer signing loan docs, notary appointments to sign docs, scheduling the buyer to sign loan docs.',
  'LOAN / LIEN PAYOFF to be cleared at closing -> NO_TAG: escrow/title clears it from the sale proceeds and our team takes no action. This covers a SOLAR loan payoff (a "paid in full" / "paid off" / payoff / "Payment Received" letter, e.g. Solar Mosaic, Solar Servicing, or Sunrun) AND a CONCIERGE / seller bridge/renovation-loan payoff statement (e.g. Compass Concierge, or Notable / Concierge Capital, noreply@notablefi.com). It holds even when the newest message is just the agent forwarding the letter to escrow, and even though it carries a payoff attachment and an "Action Required"-style subject. Do NOT route it by buyer/seller side, and do NOT route it to Megan merely because she is cc\'d or the thread says "Megan\'s team". EXCEPTION: if the email specifically DIRECTS the ask to Megan (addresses Megan by name, or asks Megan / our team to handle the payoff) -> Megan.',
  'NOTARY appointments and scheduling of ANY kind — escrow (or anyone) coordinating with the client to book, confirm, reschedule, or arrange a notary signing (time, date, location, mobile notary). ALWAYS NO_TAG; our team takes no action on notary scheduling (a big email clog).',
  'ESTIMATED closing statement (must be estimated, not final).',
  'Appraisal has been scheduled, or reaching out to schedule the appraisal.',
  'Wire instructions / deposit instructions.',
  'Third-party deposit form.',
  'CONFIRMING escrow due dates (only a confirmation — a QUESTION about due dates goes to Megan).',
  'Notice to Perform PDF received (no action beyond filing to drive).',
  'A routine incoming CDA DOCUMENT delivery from Christie\'s commission finance (csfinance@ciresocal.com or jennifer@ciresocal.com) whose only purpose is to DELIVER an attached CDA (e.g. subject "CDA - [address]", body just "please find the attached CDA", no question or request) is a no-action document drop (file to drive) -> NO_TAG, even though it carries the CDA attachment. This applies ONLY to csfinance@ciresocal.com or jennifer@ciresocal.com simply attaching a finished CDA; a CDA REQUEST, a request to prepare or modify a CDA, or a CDA question still goes to Belle.',
  'Accepted calendar invite.',
  'Automatic Reply / Out of Office.',
  'Subject line that is just "Split on [address]".',
  'A DocuSign that is NOT completed (we are only copied on delivery, often from an escrow officer).',
  'A Voided DocuSign.',
  'Inspection SCHEDULING — booking/arranging an inspection (no report attached or linked) — is NO_TAG. But a request to SEND or PROVIDE a COPY of an inspection report is NOT NO_TAG (see the routing note on document-copy requests).',
];

// ---------------------------------------------------------------------------
// ROUTING NOTES — cross-cutting disambiguation the classifier must apply. These
// are the "read the whole doc, not just keywords" rules.
// ---------------------------------------------------------------------------
const ROUTING_NOTES = [
  'AN ANSWER TO OUR QUESTION GOES TO WHOEVER OWNS THE SUBJECT, NOT TO WHOEVER ASKED. Megan sends most requests from her own address on behalf of the whole team, so "Megan asked, they answered" is NEVER on its own a reason to route to Megan. Read what was asked and route by that lane: an RFR / Receipt for Reports, seller disclosures, inspections-or-BIW on a SELLER-side deal -> Ethan; buyer-side disclosures -> Edelyn; repairs/RR -> Jill; escrow paperwork, close date, EMD, CDA -> Belle. Example (11241 Peach Grove, Oct 2026): Megan asked the agent for "RFR2 - need buyer initials, Property Inspections or BIW, Termite Inspection or BIW" on a seller-side deal and the agent replied "Yes" -> Ethan, not Megan. Route to Megan only when the subject itself is hers (leases, a general services inquiry, a phone-call request to her).',
  'INSPECTION REPORTS: THE SIDE FIRST, THEN WHO SENT IT. When WE REPRESENT THE BUYER (or dual), every inspection report, invoice or receipt, attached or linked, from anyone (inspector, our agent forwarding it, vendor, escrow) -> Edelyn, to upload (Megan, 2026-11-19). Otherwise WHO SENT THE REPORT decides: from the buyer\'s agent, an inspector, a vendor or escrow -> Belle. From OUR SELLER CLIENT (the homeowner, typically a personal email address, often forwarding to us from their own inbox with phone-signature lines like "Sent via the Samsung Galaxy") sending reports, remediation or repair records, invoices, permits/sign-offs or photos of work -> Ethan, for the seller disclosures. A subject like "2402ACC remediation 7" with no full address is still the seller\'s.',
  'SENDER TYPE matters. The same words route differently from an Escrow Officer, an Agent, a DocuSign notification, or a Client (buyer/seller). Use the sender to disambiguate.',
  'ATTACHMENTS: when the body is uninformative (e.g. "please see the attached"), use the ATTACHMENT FILENAME to identify the document and route by it — e.g. a filename naming a "Cancellation of Contract" / cancellation -> Jill, "Request for Repairs"/RR -> Jill, an addendum -> Jill, an AVID -> Ethan/Edelyn by side. You only have the FILENAME, not the PDF contents. If the body is uninformative AND neither the subject nor the attachment filename reveals the document type (e.g. the file is named only by the property address), route to BELLE for human triage — she opens the document and decides. Prefer Belle-triage over UNSURE for an undeterminable-attachment email.',
  'DOCUMENT-COPY REQUESTS are ACTIONABLE, never NO_TAG: a request to SEND / PROVIDE a copy of a document we may have on file (an inspection report, work order, receipt, disclosure, etc.) needs someone to check the file and send it. Route it — an inspection-report copy -> Belle; a disclosure -> Edelyn/Ethan by side. If the email is a jumble of asks or has no property address to identify the deal/owner, default to Needs Attention (a human triages). Do NOT mark it NO_TAG just because it also mentions inspection scheduling.',
  'SIDE from the counterparty\'s own words: when the SENDER (the opposing agent/broker) refers to "MY seller" / "my listing" / "the seller I represent", THEY are on the seller side, so WE are on the BUYER side -> buyer-side routing (e.g. an AVID/disclosure -> Edelyn). If they say "MY buyer", we are the SELLER side -> Ethan. This is a reliable side signal when present, and beats guessing from a document\'s name.',
  'An AVID (Agent Visual Inspection Disclosure) sent "for signatures" routes by WHO must SIGN it, which follows the side we represent: needs the SELLER\'s signature -> Ethan; needs the BUYER\'s signature -> Edelyn. The document name ("Buyer Agent AVID", "Selling Agent AVID") refers to who PREPARED it, NOT which side signs — do NOT route on the name. If the side is known (side tag or deal list), use it.',
  'The word "AUDIT" splits two ways: a PURCHASE CONTRACT audit (reviewing the RPA/contract itself) -> Allana. A question about what documents are still OUTSTANDING / needed or whether the SELLER has signed / where to find the seller\'s docs -> Ethan (seller-side file/document status). Use the side and what is being audited to tell them apart.',
  'DEAL TYPE comes from the SUBJECT + WHOLE THREAD, not just the newest message. The newest message is the immediate ask; the thread tells you what KIND of deal it is (lease, purchase, listing) and therefore who owns the file. Route by the file owner. Example: a thread whose subject/attachments show a LEASE (Residential Lease, RLMM, month-to-month, "Lease Contract") belongs to Megan even if the newest message is a generic question about compensation, payment, or timing — do not route that to Belle/others on the strength of the newest message alone.',
  'BUYER vs SELLER side flips disclosure routing: buyer-side disclosure work -> Edelyn, seller-side disclosure work -> Ethan. Prefer a side tag if one is present; otherwise infer side from the content.',
  'LOAN / LIEN PAYOFFS (solar loan payoffs such as Solar Mosaic / Solar Servicing / Sunrun, and concierge / bridge loan payoffs such as Compass Concierge / Notable / Concierge Capital) are NO_TAG unless the email directs the ask to Megan — see the "LOAN / LIEN PAYOFF" no-tag rule.',
  'STRONG PRIOR from sub-labels: if a "Buyer Disclosures" sub-label is present the handler is USUALLY Edelyn; if a "Seller Signed Disclosures" sub-label is present it is USUALLY Ethan. Follow this unless the content clearly indicates a different person.',
  'The abbreviation "RFR" is AMBIGUOUS — read the context: "Receipt for Reports" (acknowledging/signing receipt of the inspection/disclosure REPORTS — part of the disclosure flow, e.g. "signed the RFR for the reports") routes by disclosure SIDE: seller-side (e.g. a "Seller Signed Disclosures" thread) -> Ethan, buyer-side -> Edelyn. That is DIFFERENT from "Request for Repairs" (RR / RRRR — negotiating repairs) -> Jill. Do not send a Receipt-for-Reports email to Jill.',
  'VP / VOP / final walk-through: if ATTACHED requesting the SELLER signature -> Ethan; if someone is requesting us to SEND the VP/VOP -> Edelyn.',
  'Disclosures: "for the SELLER to sign" or fully-executed-by-buyer packages we receive -> Ethan; "for the BUYER to sign" (package to send the buyer) -> Edelyn. BUT see the new-file exception in the next rule before sending a seller-disclosure request to Ethan.',
  'EXCEPTION to the disclosure-side rule — THE SELLER DISCLOSURE PACKAGE GOING OUT FOR THE FIRST TIME IS BELLE, NOT ETHAN. DIRECTION decides it: the package being CREATED and SENT OUT to the sellers is new-listing / new-deal intake -> BELLE; anything COMING BACK is Ethan. Any ONE of these tells is enough: the agent asks us to \'generate disclosures\' / \'generate the disclosure package\' / \'send disclosures to the sellers\'; the agent SUPPLIES the sellers\' names and email addresses so we can send it; we do NOT have the sellers\' contacts yet (\'[name] will follow up with the sellers\' email addresses\'); or the deal is PRE-ACCEPTANCE (\'expecting multiple offers for our listing\', \'so we can return them with counter offers\'), so there is no escrow. IMPORTANT: being GIVEN the seller contact details does NOT make it Ethan\'s — it is the STRONGEST sign the package still needs sending. Ethan owns the seller-disclosure flow only ONCE IT COMES BACK: signed packages, DocuSign \'Completed:\' envelopes, chasing seller signatures, the seller\'s RFR, seller-side document-status questions. Two real examples that MUST route to BELLE, both from listing agents (the first misrouted to Ethan at 0.85 on 2026-09-21): subject \'Seller Disclosures | [address]\' — \'[name] will follow up with the sellers\' email addresses, but we would love to get disclosures sent to them today so that we can return them with counter offers\'; and subject \'Disclosures for [address]\' — \'We are expecting multiple offers for our listing at [address]. Please generate disclosures. Sellers are: [name] [email], [name] [email].\'',
  'LETTERHEAD / SOURCE is a strong signal. A document on the ESCROW COMPANY\'s letterhead (escrow instructions, escrow amendments, escrow statements — the escrow office\'s own paperwork) -> Belle. A CAR (California Association of Realtors) form is contract paperwork -> its owner: addenda / amendments -> Jill; disclosures -> Ethan or Edelyn by side.',
  'AMENDMENTS split by WHO issues them: amended ESCROW INSTRUCTIONS issued/returned by the ESCROW OFFICER (escrow-company paperwork — amended instructions, an escrow amendment for a price reduction, amended commission instructions) -> Belle. CONTRACT-side amendments on CAR forms requested or sent by an AGENT (CAR addendum, a CAR Purchase Price Amendment form, seller credit addendum, AOAA) -> Jill. So the SAME price reduction is Belle when it arrives as the escrow officer\'s amended instructions, but Jill when an agent sends a CAR Purchase Price Amendment form.',
  'Commission: the commission AMOUNT / amended-revised commission from an agent -> Belle; a commission QUESTION or concern -> Belle; amended commission INSTRUCTIONS from escrow -> Belle (Belle owns all escrow-officer amended instructions).',
  'AGENT REIMBURSEMENT AT CLOSING is BELLE. An agent paid out of pocket for a deal expense (an inspection, a repair, a report, a utility or HOA fee) and asks to be repaid out of the proceeds at closing — e.g. "[agent] paid $150 toward the pool leak inspection today, please have the buyers reimburse her at closing". Any expense and any amount qualifies. Belle owns BOTH halves: the escrow-side instruction that moves the money and the CDA it flows through. Route the WHOLE email to Belle, and never to Megan. The ask is the MONEY, not the document, so do NOT downgrade it to a filed inspection receipt just because a report or invoice PDF is attached — an invoice here is EVIDENCE OF THE AMOUNT owed. This holds whether or not the email says "CDA" and whether or not anything is attached.',
  'NEW LISTING / NEW DEAL INTAKE goes to BELLE FIRST, even when the email is addressed to Megan by name and asks for HER availability ("Hi Megan — I have a new listing, would you be available to start working with me on this?"). Belle opens and sets up every new file before it reaches Megan. Being addressed to Megan is NOT a routing signal here; the ask is a new file. Route to MEGAN only when there is NO specific deal — a general inquiry about our services, pricing, or capacity from someone not bringing a listing — or when the thread is a LEASE (Megan owns the whole lease file). A phone-call request to Megan is still Megan.',
  'Leases: CAR form "LR" -> Megan; but RLAS / SIP (leaseback or seller-in-possession after sale) -> Jill.',
  'Milestone receipts count only when in the NEWEST message (EMD received, funded, recorded/closed) and route to Belle; the same words quoted from an older message do not.',
  'Loan emails are NO_TAG: a lender LOAN-STATUS / progress update (underwriting, approval, conditions, appraisal progress, "loan update"), the physical loan DOCS arriving, buyer signing loan docs / scheduling the signing, and appraisal scheduling. Only a stated/confirmed closing date (-> Belle), an extension or change of a contingency, inspection or deadline (-> Jill, see the deadline note), or a direct ask of our team gets routed.',
  'CLOSE DATE beats the loan-docs no-tag: if an email states or confirms a specific closing date (e.g. "loan docs are coming so we can close Friday"), route to Belle to verify/update Process Street — do NOT mark it NO_TAG just because it also mentions loan docs arriving. Only a pure loan-docs-arriving note with no close date stays NO_TAG.',
  // Megan, 2026-12-04: "never clear an email that extends, postpones or changes a
  // contingency, inspection or deadline, even if it asks nothing of us. Those go to Jill."
  'NEVER CLEAR A DEADLINE CHANGE: an email that EXTENDS, POSTPONES, RESCHEDULES or CHANGES a '
    + 'contingency, an inspection, or any deadline or timeline (e.g. "the inspection is pushed to '
    + 'next week", "we will need more time on the loan contingency", "extensions to follow") goes '
    + 'to JILL, even when it asks nothing of our team and even when it arrives as a loan or '
    + 'status update. This overrides every no-tag rule. Booking a FIRST inspection with no '
    + 'change to any date is still inspection scheduling (no tag). An ETA or amendment that '
    + 'MOVES THE CLOSE DATE is Jill\'s too; Belle keeps emails that only STATE or CONFIRM a '
    + 'closing date ("we close Friday", "we are recorded").',
];

// ---------------------------------------------------------------------------
// CONFLICTS — spots where the source doc contradicted itself. Left explicit so
// they are resolved deliberately, not silently. Resolve by editing ROSTER /
// SENDER_ROUTING / ROUTING_NOTES above, then delete the entry here.
// ---------------------------------------------------------------------------
// All three source-doc conflicts resolved 2026-07-15: commission question -> Belle,
// BRBC -> Allana, PlanetRE -> Lovely, Skyslope -> Edelyn ("for now").
const CONFLICTS = [];

// ---------------------------------------------------------------------------
// MODES + MODELS (both default SAFE).
// ---------------------------------------------------------------------------
const ROUTER = {
  mode: 'live', // 'shadow' = decide + log only, mutate nothing | 'live' = apply
};

const GATE = {
  model: 'claude-haiku-4-5-20251001',
  effort: 'low',
  // Confidence levels TRUSTED to CLEAR an email on skip=true (the gate returns
  // 'high' | 'medium' | 'low'). A skip at any other level routes to Needs
  // Attention instead of being cleared.
  //
  // Why this exists: a skip marks the email read, drops it from the queue, and
  // applies no label — so a wrong skip is the one path where actionable mail
  // vanishes with nobody watching. The gate runs FIRST, on every email, before
  // the classifier ever sees it. This mirrors CLASSIFIER.confidenceThreshold,
  // which already blocks a shaky NO_TAG from silently clearing for the same
  // reason. Rule 6 ("if unsure, return skip_assignment = false") is a fail-safe
  // in the PROMPT; this is the one in the CODE.
  //
  // To tighten: drop 'medium' so only a high-confidence skip may clear.
  trustedSkipConfidence: ['high', 'medium'],
};

const CLASSIFIER = {
  mode: 'live', // 'shadow' = log the would-be person, still apply Needs Attention | 'live'
  // Model: Opus. Haiku trial (2026-07-17) was rejected — in the shadow day it made
  // 2 CONFIDENT misroutes to the wrong person (should-be-Ethan -> Jill@0.95,
  // should-be-Jill -> Allana@0.85), which is the one failure the confidence gate
  // can't catch (high-confidence wrong answers sail past the threshold). Opus
  // routed cleanly across 200+. Opus costs ~5x Haiku, but dropping Zapier to the
  // 50k tier once labeling moves in-house more than covers it, so Opus is net
  // cost-positive AND accurate.
  model: 'claude-opus-4-8',
  effort: 'medium', // log-only (the ledger's Effort column); not sent to the API
  confidenceThreshold: 0.7,
};

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------
function matchedCategory(labelNames = []) {
  const set = new Set(labelNames.map((n) => String(n).toLowerCase()));
  for (const cat of Object.keys(CATEGORY_ROUTING)) {
    if (set.has(cat.toLowerCase())) return cat;
  }
  return null;
}

function personForCategory(cat) {
  return CATEGORY_ROUTING[cat] || null;
}

// Deterministic sender override -> person name, or null. Matches full address
// first, then the bare domain.
function personForSender(fromHeader) {
  if (!fromHeader) return null;
  const m = String(fromHeader).match(/[<\s]?([^<>\s@]+@[^<>\s]+)>?/);
  const email = (m ? m[1] : String(fromHeader)).toLowerCase().replace(/>$/, '');
  if (SENDER_ROUTING[email]) return SENDER_ROUTING[email];
  const domain = email.split('@')[1];
  if (domain && SENDER_ROUTING[domain]) return SENDER_ROUTING[domain];
  return null;
}

// Deterministic subject override -> person name, or null. First matching
// SUBJECT_ROUTING pattern wins.
function personForSubject(subject) {
  if (!subject) return null;
  const s = String(subject);
  for (const rule of SUBJECT_ROUTING) {
    if (rule.pattern.test(s)) return rule.person;
  }
  return null;
}

// True if any of the message's labels equals `tag`, or is a nested sub-label
// ending in `.../tag` (Gmail stores nested labels as full slash-paths).
function labelsInclude(labelNames, tag) {
  const t = String(tag).toLowerCase();
  return labelNames.some((n) => {
    const ln = String(n).toLowerCase();
    return ln === t || ln.endsWith('/' + t);
  });
}

// Side implied by the message's current labels, or null if no side tag present.
function sideFromLabels(labelNames = []) {
  if (SIDE_TAGS.buyer.some((t) => labelsInclude(labelNames, t))) return 'buyer';
  if (SIDE_TAGS.seller.some((t) => labelsInclude(labelNames, t))) return 'seller';
  return null;
}

// The person a present side sub-label usually implies (strong prior), or null.
// ---------------------------------------------------------------------------
// COMPLETED DISCLOSURE ENVELOPES — deterministic, by side (2026-10-05).
// "Completed: 11922 Sunshine MCA, SBSA" from DocuSign, buyer side per the deal
// list, went to Needs Attention: the classifier never read MCA/SBSA as
// disclosures and guessed Jill @0.55. A DocuSign "Completed:" envelope that
// names ONLY disclosure form codes is the signed disclosures coming back, so
// it goes to the side's disclosure owner (SIDE_TAG_ROUTING: buyer -> Edelyn,
// seller -> Ethan) with no model call. Any other code in the subject (RR, ADM,
// ETA, CR, a counter, the RPA) or an unknown side leaves it to the classifier.
// Advisories that ride with the RPA (BIA, BHIA, WFA, FHDA) and RFR (which can
// mean Request for Repairs) are deliberately NOT in the set.
// ---------------------------------------------------------------------------
const DISCLOSURE_CODES = new Set([
  'TDS', 'SPQ', 'ESD', 'AVID', 'FHDS', 'DSDT', 'LPD', 'WCMD', 'WHSD', 'SFLS', 'MCA', 'SBSA',
  'WFDA', 'DIA', 'NHD', 'NHDS', 'ABA', 'BHAA', 'CWRA', 'PTR', 'EHA', 'SPT', 'RCSD',
]);
// Side qualifiers that may sit beside a code: "LA AVID", "AVID-BA", "RCSD-S".
const CODE_QUALIFIERS = new Set(['LA', 'BA', 'S', 'B']);

/** The disclosure codes a "Completed:" subject names, or null if it names anything else. */
function completedDisclosureCodes(subject) {
  const m = String(subject || '').match(/^(?:\s*(?:re|fwd|fw)\s*:\s*)*completed\s*:\s*(.+)$/i);
  if (!m) return null;
  const tokens = m[1].match(/\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*\b/g) || [];
  const codes = [];
  for (const t of tokens) {
    if (!/[A-Z]{2}/.test(t)) continue; // a lone initial or a number-ish token
    const parts = t.split('-');
    const core = parts.filter((x) => !CODE_QUALIFIERS.has(x));
    if (!core.length) continue; // "LA" / "BA" on their own
    if (core.length !== 1 || !DISCLOSURE_CODES.has(core[0])) return null; // anything else -> classifier
    codes.push(t);
  }
  return codes.length ? codes : null;
}

function personForCompletedDisclosure(subject, side) {
  if (!side) return null;
  const codes = completedDisclosureCodes(subject);
  const person = codes ? (SIDE_TAG_ROUTING[side] || null) : null;
  return person ? { person, codes } : null;
}

function personForSideTag(side) {
  return side ? (SIDE_TAG_ROUTING[side] || null) : null;
}

// Person hints implied by a thread's labels: [{ label, person }] for every
// LABEL_HINTS entry present. Passed to the classifier as strong priors.
function labelHints(labelNames = []) {
  const out = [];
  for (const [label, person] of Object.entries(LABEL_HINTS)) {
    if (labelsInclude(labelNames, label)) out.push({ label, person });
  }
  return out;
}

module.exports = {
  TENANT,
  LABELS,
  SKIP_BEHAVIOR,
  CATEGORY_ROUTING,
  SIDE_TAGS,
  SIDE_TAG_ROUTING,
  LABEL_HINTS,
  SENDER_ROUTING,
  SUBJECT_ROUTING,
  ROSTER,
  PAIRS,
  NO_TAG_RULES,
  ROUTING_NOTES,
  CONFLICTS,
  ROUTER,
  GATE,
  CLASSIFIER,
  matchedCategory,
  personForCategory,
  personForSender,
  personForCompletedDisclosure,
  completedDisclosureCodes,
  personForSubject,
  sideFromLabels,
  personForSideTag,
  labelHints,
};
