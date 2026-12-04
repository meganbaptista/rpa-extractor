// netlify/functions/lib/rpa-fields.js
//
// SINGLE SOURCE OF TRUTH for the RPA extraction field schema. Required by both
// extract.js (legacy /extract endpoint, external/Zapier callers) and
// extract-background.js (the live submit->poll worker). Kept here so a field
// change can never again go live in one path but not the other.
//
// Pure data: no requires, no closure dependencies -> esbuild bundles it cleanly
// into each function. Lives in lib/ so Netlify does not treat it as a function.

const FIELDS = {
      // ─── PROPERTY ─────────────────────────────────────────────────────────
      property_address: {
        type: "string",
        description: "Full property address as a single string: street, city, state, and 5-DIGIT ZIP only — e.g. '100 Example Ave, Exampleville, CA 90000'. Priority source order: (1) Property Profile Report header; (2) MLS Listing header; (3) RPA paragraph 1B as last resort — agents sometimes mistype street type, e.g. 'Drive' vs 'Terrace'. CRITICAL — FORMAT RULES (apply to whichever source you use): (a) 5-DIGIT ZIP ONLY. If the source shows a ZIP+4 extension (e.g. '90000-1234'), DROP the '-1234' and return just '90000'. (b) NO COUNTY. The property profile header often appends the county after the ZIP (e.g. '200 Sample St #4, Exampleville, CA 90001-4785, Los Angeles County') — return '200 Sample St #4, Exampleville, CA 90001' with NO county name and NO +4 extension. (c) Use the FULL street + city + state + ZIP from the header — NOT just the street line. Do NOT return only '200 Sample Street Unit 4' when the full address '200 Sample St #4, Exampleville, CA 90001' is available. If a city/state/ZIP is shown elsewhere on page 1 of the property profile (e.g. in 'Tax Billing City & State'), use those to complete the address. Empty string only if no source has the address."
      },
      apn: { type: "string", description: "Assessor's Parcel Number from RPA page 1 paragraph 1B or property profile. Empty string if not found." },
      county: { type: "string", description: "County name only, WITHOUT the word 'County' — e.g. 'Los Angeles', never 'Los Angeles County'. Proper case. The property profile header appends 'County' after the name (e.g. '...90001, Los Angeles County'); strip it." },
      city: { type: "string", description: "City name. Proper case." },
      zip_code: { type: "string", description: "5-digit ZIP code." },
      year_built: { type: "string", description: "Year structure was built, from MLS or property profile." },
      property_type: {
        type: "string",
        description: "Use PROP SUB TYPE from MLS or Type from Property Profile. NEVER derive from contract form name. Valid values: SFR, Condo, Townhouse, PUD, Probate, Revocable Trust, Vacant Land, Mobile Home, New Construction, Commercial, Duplex, Triplex, Quadruplex. When the MLS sub type says Townhouse or Single Family Residence, use that. When the only source is the Property Profile and its Type is PUD, add its County Land Use in parentheses, which says whether it is attached: e.g. 'PUD (Attached SFR - Not Condo)' or 'PUD (Detached SFR)'."
      },

      // ─── SQUARE FOOTAGE — return ONLY numeric values, never the field label ─
      sqft_structure: {
        type: "string",
        description: "Building square footage from the Property Profile Report ONLY. Find the 'Building Sq Ft' row in the CHARACTERISTICS section on page 2 (NOT the 'MLS Sq Ft' summary box on page 1). RETURN ONLY THE VALUE — do NOT include the field label 'Building Sq Ft:'. Example: source shows 'Building Sq Ft: 2,888' → return '2,888'. EXCEPTION: if the property profile shows BOTH a tax-recorded value AND an MLS value distinctly (e.g. 'Tax: 1,666 / MLS: 6,087'), return both with their qualifying labels: 'Tax: 1,666 MLS: 6,087'. Empty string if no property profile is provided."
      },
      sqft_lot: {
        type: "string",
        description: "Lot size from the Property Profile Report ONLY. Find the 'Lot Area' row in the CHARACTERISTICS section. RETURN ONLY THE NUMERIC VALUE — do NOT include the field label 'Lot Area:'. Example: source shows 'Lot Area: 8,712' → return '8,712'. Empty string if no property profile is provided."
      },

      // ─── DATES ────────────────────────────────────────────────────────────
      date_rpa_prepared: {
        type: "string",
        description: "ISO date (YYYY-MM-DD) of the RPA. The ONLY valid source is the literal label 'Date Prepared:' (with the colon) at the top-left of page 1 of the original purchase agreement (RPA / VLPA / RIPA / CPA). Confirm you are on page 1 by checking the footer for 'RPA REVISED 12/25 (PAGE 1 OF 17)' or similar. CRITICAL — DO NOT use any of these (every one of these is a known wrong-source error): the 'Date' field at the top of a Buyer Counter Offer (BCO), the 'Date' field at the top of a Seller Counter Offer (SCO), any signature/acceptance date, paragraph 33 acceptance date, the DocuSign envelope timestamp in the document header, or the property-address-line date that appears on pages 2-17 of the RPA. The label 'Date Prepared:' appears EXACTLY ONCE in the entire document set, on RPA page 1 only. If you cannot locate the literal label 'Date Prepared:', return empty string — do NOT substitute any other date."
      },
      date_of_acceptance: { type: "string", description: "ISO date (YYYY-MM-DD) the last party signed the FINAL accepted document — that is, the latest counter offer if any exist, otherwise the original RPA acceptance in paragraph 33." },
      emd_due_date: { type: "string", description: "Earnest money deposit due date in ISO format. Calculated from RPA paragraph 3D(1) ('within 3 business days after Acceptance' by default)." },
      emd_amount: { type: "string", description: "Initial deposit dollar amount from RPA paragraph 3D(1), e.g. '39,000' or '39000.00'." },
      close_of_escrow_date: { type: "string", description: "ISO date for COE from RPA paragraph 3B (either days-after-acceptance calculated, or specific date)." },
      loan_contingency_date: { type: "string", description: "ISO date for loan contingency removal per RPA paragraph 3L(1). Empty if 'No loan contingency' is checked." },
      appraisal_contingency_date: { type: "string", description: "ISO date for appraisal contingency removal per RPA paragraph 3L(2). Empty if 'No appraisal contingency' is checked." },
      inspection_contingency_date: { type: "string", description: "ISO date for investigation/inspection contingency per RPA paragraph 3L(3)." },
      seller_disclosures_due_date: { type: "string", description: "ISO date Seller must deliver disclosures per RPA paragraph 3N(1)." },
      sprp_date: { type: "string", description: "Seller Purchase of Replacement Property contingency date if SPRP addendum attached. Empty if not applicable." },
      cop_date: { type: "string", description: "Sale of Buyer's Property contingency date if COP addendum attached. Empty if not applicable." },

      // ─── DAY COUNTS + COP/SPRP TIMING (2026-10-01) ────────────────────────
      // The dates above are worked out from Acceptance, which is WRONG on a
      // deal whose time periods wait for a COP/SPRP release (SPRP 2A, COP 11A).
      // These keep the raw counts so Keeva can recompute every date from the
      // release day instead. Counts are as FINALLY agreed: a counter offer or
      // addendum that changes a number wins over the RPA. Digits only.
      close_of_escrow_days: { type: "string", description: "RPA paragraph 3B as finally agreed: the NUMBER of Days after Acceptance if close of escrow is written as days (e.g. '30'). Empty string if close of escrow is written as a specific calendar date instead. Digits only." },
      close_of_escrow_specific_date: { type: "string", description: "RPA paragraph 3B as finally agreed: ISO date (YYYY-MM-DD) ONLY if close of escrow is written as a specific calendar date (the 'on ___ (date)' option). Empty string if it is written as a number of Days after Acceptance. A specific-date close of escrow never moves with a COP/SPRP." },
      // POSSESSION (Megan, 2026-11-25: it moves with close of escrow only when the contract says "X days after close"; "possession 12/25/2026" stays put).
      possession_timing: { type: "string", description: "When the Seller delivers possession, as finally agreed (the RPA's delivery-of-possession item, or a counter offer or addendum that changes it): 'At close' if possession is upon / at close of escrow, 'Days after close' if it is a number of days after close of escrow, 'Specific date' if it is written as a calendar date. Empty string if nothing is written or it is unreadable." },
      possession_days_after_close: { type: "string", description: "ONLY when possession_timing is 'Days after close': the number of days after close of escrow, digits only. Empty string otherwise." },
      possession_date: { type: "string", description: "ONLY when possession_timing is 'Specific date': ISO date (YYYY-MM-DD). Empty string otherwise." },
      emd_business_days: { type: "string", description: "RPA paragraph 3D(1) as finally agreed: the number of BUSINESS days after Acceptance the initial deposit is due (printed default 3 unless another number is written in its blank). Digits only. Empty if unreadable." },
      inspection_contingency_days: { type: "string", description: "RPA paragraph 3L(3) investigation contingency as finally agreed: the number of Days after Acceptance (the printed default unless another number is written in its '(or __)' blank, or a counter offer changes it). Digits only. Empty if unreadable." },
      loan_contingency_days: { type: "string", description: "RPA paragraph 3L(1) loan contingency as finally agreed: the number of Days after Acceptance. Digits only. Empty if 'No loan contingency' is checked or unreadable." },
      appraisal_contingency_days: { type: "string", description: "RPA paragraph 3L(2) appraisal contingency as finally agreed: the number of Days after Acceptance. Digits only. Empty if 'No appraisal contingency' is checked or unreadable." },
      seller_disclosures_days: { type: "string", description: "RPA paragraph 3N(1) as finally agreed: the number of Days after Acceptance the Seller must deliver disclosures. Digits only. Empty if unreadable." },

      sprp_attached: { type: "string", description: "Yes/No. 'Yes' if a C.A.R. SELLER'S PURCHASE OF REPLACEMENT PROPERTY (SPRP) addendum is in the packet (it may be attached to the RPA or to a counter offer)." },
      sprp_finding_days: { type: "string", description: "SPRP paragraph 1A 'FINDING REPLACEMENT PROPERTY': the number of Days after Acceptance the Seller has to remove the contingency (printed '17 (or __)' - return the written number if the blank is filled, else 17). Digits only. Empty if no SPRP." },
      sprp_already_in_contract: { type: "string", description: "Yes/No. SPRP paragraph 1B: 'Yes' only if the box 'Seller has entered into a contract to acquire replacement property' is CHECKED. 'No' if unchecked. Empty if no SPRP." },
      sprp_close_contingency: { type: "string", description: "Yes/No. SPRP paragraph 1C 'CLOSE OF REPLACEMENT PROPERTY': 'Yes' only if its box is CHECKED. Empty if no SPRP." },
      sprp_time_periods: { type: "string", description: "SPRP paragraph 'TIME PERIODS' (2A on the 6/26 form): return exactly 'As in Agreement' if the 'remain as specified in the Agreement' box is CHECKED, or 'After removal' if it is NOT checked (the form's default: time periods begin the Day after Seller removes the Finding Replacement Property Contingency). Empty if no SPRP. Read the box itself; never infer from other paragraphs." },
      sprp_deposit_timing: { type: "string", description: "SPRP paragraph 'BUYER'S DEPOSIT' (2B on the 6/26 form): 'As in Agreement' if the 'as specified in the Agreement' box is CHECKED, 'After removal' if NOT checked (default: 3 business Days after Seller's removal notice). Empty if no SPRP." },
      sprp_coe_extension: { type: "string", description: "SPRP paragraph 'CLOSE OF ESCROW' (2C on the 6/26 form): if a box is checked, the extension literally, e.g. '30 additional Days' or 'until 2026-12-15'. Empty if neither box is checked or no SPRP." },

      cop_attached: { type: "string", description: "Yes/No. 'Yes' if a C.A.R. CONTINGENCY FOR SALE OF BUYER'S PROPERTY (COP) addendum is in the packet." },
      cop_type: { type: "string", description: "COP paragraph 1: return exactly 'A' (contract AND close of escrow on Buyer's Property - the default when neither B nor C is checked), 'B' if the 'Only entering into a contract' box is checked, or 'C' if the 'Only the close of escrow... already in escrow' box is checked. Empty if no COP." },
      cop_contract_days: { type: "string", description: "COP paragraph 2A: the number of Days after Acceptance the Buyer has to enter into a contract for the sale of Buyer's Property (printed '17 (or __)'). Digits only. Empty if no COP or if paragraph 1C is checked." },
      cop_buyer_coe_date: { type: "string", description: "COP paragraph 1C: ISO date of the Buyer's Property's contractual close of escrow, if written. Empty otherwise." },
      cop_close_days_before: { type: "string", description: "COP paragraph 4 option (ii): if its box 'no later than __ Days prior to the scheduled close of escrow of Seller's Property' is CHECKED, the number of Days (printed '5 (or __)'). Empty if unchecked (Buyer's Property must then close by Seller's close of escrow) or no COP." },
      cop_time_periods: { type: "string", description: "COP paragraph 11A 'CONTRACT OBLIGATIONS OTHER THAN DEPOSIT': return exactly 'As in Agreement' if its box is NOT checked (the form's default), or 'After buyer delivery' if the box 'on the Day after Buyer Delivers to Seller any of the following' IS checked. Empty if no COP. Read the box itself." },
      cop_deposit_timing: { type: "string", description: "COP paragraph 11B 'BUYER'S DEPOSIT': 'As in Agreement' if its box is NOT checked, 'After buyer delivery' if the 'within 3 business days after Buyer Delivers' box IS checked. Empty if no COP." },

      // ─── PRICE & FINANCIAL ────────────────────────────────────────────────
      // ─── COUNTERS + BACK-UP (2026-10-11) ─────────────────────────────────
      // Counted here so the separate counter read (lib/counter-terms.js) runs
      // only on packets that have counters; it reads the Acceptance date off
      // the last counter's acceptance signature.
      counter_offers_in_packet: { type: "string", description: "How many counter offer documents are in this packet: Seller Counter Offers (SCO), Buyer Counter Offers (BCO), Seller Multiple Counter Offers (SMCO), Buyer Multiple Counter Offers (BMCO). Count each counter document once. Digits only; '0' if there are none." },
      backup_offer: { type: "string", description: "Yes/No. 'Yes' if this purchase agreement is a BACK-UP offer: a C.A.R. Back-Up Offer Addendum (BUO) is in the packet, or the agreement or a counter states it is accepted in back-up position. 'No' otherwise." },

      final_purchase_price: { type: "string", description: "Final agreed purchase price. Use the LATEST counter offer price (BCO or SCO) if any exist; otherwise use RPA paragraph 3A. Numeric only, e.g. '1315000' or '1,315,000'." },
      buyer_agent_commission_amount: { type: "string", description: "Buyer's broker compensation AS FINALLY AGREED: RPA paragraph 3G(3), unless a counter offer (SCO, SMCO, BCO) or addendum changes it - then the LATEST one (e.g. 'Seller shall pay 2% Buyer's Broker Compensation' -> '2%'). Either percentage (e.g. '2.5%') or fixed amount (e.g. '$15,000')." },
      seller_credit_referenced: { type: "string", description: "Yes/No. 'Yes' if any Seller credit to Buyer is referenced in paragraph 3G(1) or 3G(2); 'No' otherwise." },
      is_all_cash: { type: "string", description: "Yes/No. 'Yes' if 'All Cash' box is checked in RPA paragraph 3A; 'No' if a loan amount is specified." },
      // Megan, 2026-10-06: read it off the boxes so the wizard's "FHA/VA loan?" is filled and she only verifies.
      fha_va_loan: { type: "string", description: "Yes/No. 'Yes' ONLY if the 'FHA' box or the 'VA' box is CHECKED in RPA paragraph 3E(1) (First loan) or 3E(2) (Additional financed amount), in the 'Conventional or, if checked' column; also 'Yes' if a counter offer or addendum changes the financing to FHA or VA. 'No' when those boxes are empty (conventional), and on an all-cash offer. TRAP: the row 'If FHA or VA checked, Deliver list of lender required repairs' is printed on EVERY RPA - it is a label, not a checked box, and never means Yes. Read the checkbox itself." },

      // ─── HOME WARRANTY ────────────────────────────────────────────────────
      home_warranty: { type: "string", description: "Yes/No. 'Yes' if home warranty is included per RPA paragraph 3Q(18); 'No' if 'Buyer waives home warranty plan' is checked." },
      home_warranty_who_pays: { type: "string", description: "'Buyer', 'Seller', or 'Both' per RPA paragraph 3Q(18). Empty if waived." },
      home_warranty_amount: { type: "string", description: "Dollar cap on Seller's contribution to home warranty per paragraph 3Q(18) (e.g. '800.00'). Empty if not specified or waived." },
      home_warranty_company: { type: "string", description: "Issuer/company name from paragraph 3Q(18) 'Issued by:' field. Empty if not specified." },

      // ─── BUYER ────────────────────────────────────────────────────────────
      buyer_names: { type: "string", description: "CRITICAL ANTI-SWAP RULE: The buyer is the party listed on the 'THIS IS AN OFFER FROM ___' line on RPA paragraph 1A (page 1) — the party making the offer to purchase. The buyer is NEVER the current property owner from the Property Profile. If the name you are about to return matches the Property Profile's 'Owner Name' or 'Owner Name 2' field, STOP — that name is the seller. Re-read RPA paragraph 1A and return the OFFER FROM party instead.\n\nSOURCE: The ONLY valid source is the 'THIS IS AN OFFER FROM ___' line on page 1 of the RPA (paragraph 1A). Do NOT use property profile (that's the seller), MLS, or anywhere else.\n\nMULTI-LINE / 3+ BUYERS: The 'THIS IS AN OFFER FROM' buyer entry on paragraph 1A frequently spans MORE THAN ONE LINE when there are three or more buyers — the names wrap, and on DocuSign/Authentisign-filled RPAs the filled buyer name often renders as a separate overlay that can sit slightly below or apart from the main offer-from line (sometimes down near the page-1 footer / initials band). Capture EVERY name in that offer-from buyer entry, including any second/continuation line — do NOT stop after the first line. Example: a page where the buyer value reads 'Lauri Grenner, Devyn Grenner' on the first line and 'Brian Smilowitz' just below it is THREE buyers; return all three: 'Lauri Grenner, Devyn Grenner, Brian Smilowitz'. CROSS-CHECK: the number of buyers you list should match the number of people who signed the RPA buyer signature block (paragraph 32D) and initialed the page footers — if more parties signed or initialed as Buyer than names you found on the first offer-from line, you missed a continuation-line buyer; re-read 1A and include them.\n\nENTITY BUYERS: An entity (trust, LLC, estate, corporation) can be the BUYER — do NOT assume entities are always sellers. If the 'THIS IS AN OFFER FROM' line, or RPA paragraph 32B 'ENTITY BUYERS', names an entity, copy the full entity name into buyer_names (e.g. 'Beckman Family Trust dated February 18, 1993'). Entity names are not in Last-First order and do not need rebuilding. The individual trustees/members who sign on the entity's behalf go in buyer_signer_1..4, NOT here.\n\nPRESERVE the exact separator used in the source document — if buyers are listed with commas (e.g. 'John Smith, Jane Smith'), return them with commas. Do not change commas to ' and ' or vice versa. Mirror the source formatting exactly.\n\nNEVER return a placeholder. If you cannot read the buyer's name (page blank, blurry, or missing), return an EMPTY STRING — do NOT return '<UNKNOWN>', 'UNKNOWN', 'N/A', 'TBD', 'see addendum', or any other stand-in. A blank the user fills in is correct; a fake placeholder is not." },
      buyer_entity_name: { type: "string", description: "Full legal entity name if the BUYER is a trust, LLC, estate, or corporation. Source: RPA paragraph 32B 'ENTITY BUYERS' Full entity name field, or the paragraph 1A 'THIS IS AN OFFER FROM' line. Empty string if the buyer is an individual. NEVER source from the property profile — the buyer is not the owner of record." },
      buyer_type: { type: "string", description: "Exactly one of: Individual, Trust, LLC, Estate, Power of Attorney — for the BUYER. Default to Individual if unclear. Determine from the CONTRACT only: RPA paragraph 32B 'ENTITY BUYERS' box and the paragraph 1A offer-from name. If 1A names a trust or paragraph 32B is completed as a trust → 'Trust'; if the name ends in 'LLC' → 'LLC'; 'Estate of' → 'Estate'; etc. NEVER infer buyer_type from the property profile — the buyer is the party making the offer, not the owner of record. An entity can be the buyer; do not assume entities are sellers." },
      buyer_signer_1: { type: "string", description: "First actual human signer on the BUYER side (a real person, not the entity name). For an entity buyer, this is the first Legally Authorized Signer from RPA paragraph 32B (e.g. a trustee). For an individual buyer, the first buyer. Empty if not applicable." },
      buyer_signer_2: { type: "string", description: "Second human signer on the buyer side. Empty if only one." },
      buyer_signer_3: { type: "string", description: "Third human signer on the buyer side. Empty if not applicable." },
      buyer_signer_4: { type: "string", description: "Fourth human signer on the buyer side. Empty if not applicable." },
      buyer_1: {
        type: "string",
        description: `First buyer, split out for downstream systems that need one buyer per field. ONE HUMAN OR ONE ENTITY PER SLOT. Source: the RPA paragraph 1A "THIS IS AN OFFER FROM" buyer entry — which can WRAP onto a second/continuation line when there are 3+ buyers; include every name across ALL lines (and paragraph 32B for the full entity name). These names are already in natural First-Last order — do NOT rebuild them like the courthouse Last-First seller fields.

SPLITTING RULES:
• Individual buyers listed together like 'James Gann, Camila Gann' or 'James & Camila Gann' → one person per slot: buyer_1: 'James Gann', buyer_2: 'Camila Gann'. A ',' or '&' between names means SEPARATE PEOPLE.
• Couple sharing a surname like 'Nick & Marina Avedissian' → buyer_1: 'Nick Avedissian', buyer_2: 'Marina Avedissian' (append the shared surname to each).
• THREE OR MORE buyers often WRAP onto a second line on 1A — e.g. 'Lauri Grenner, Devyn Grenner' on the first line and 'Brian Smilowitz' just below it. Treat every name across BOTH lines as its own buyer: buyer_1 'Lauri Grenner', buyer_2 'Devyn Grenner', buyer_3 'Brian Smilowitz'. Never ignore the continuation line.

ENTITY BUYERS: an entity (LLC, trust, estate, corporation) is ONE legal buyer that fills exactly ONE slot regardless of how many trustees or members it has. buyer_1 = the FULL entity name, and buyer_2..4 are empty. NEVER split an entity name on its internal commas — a trust name often contains a comma in its date. Example: 'Beckman Family Trust dated February 18, 1993' → buyer_1: 'Beckman Family Trust dated February 18, 1993', buyer_2..4 empty. The individual trustees/members who sign on the entity's behalf are captured in buyer_signer_1 through buyer_signer_4, NOT here.

buyer_1 must NEVER be blank — at minimum the primary buyer goes here.` },
      buyer_2: { type: "string", description: "Second buyer, one human or entity per slot. See buyer_1 description for splitting rules. Empty string if there is only one buyer (including any single entity buyer)." },
      buyer_3: { type: "string", description: "Third buyer, one human or entity per slot. See buyer_1 description for splitting rules. Empty string if there are fewer than three buyers." },
      buyer_4: { type: "string", description: "Fourth buyer, one human or entity per slot. See buyer_1 description for splitting rules. Empty string if there are fewer than four buyers." },

      // ─── SELLER ───────────────────────────────────────────────────────────
      seller_names: {
        type: "string",
        description: `CRITICAL ANTI-SWAP RULE: The seller is the current property owner shown in the Property Profile's 'Owner Name' and 'Owner Name 2' fields. The seller is NEVER the party in 'THIS IS AN OFFER FROM ___' on RPA paragraph 1A — that's the buyer. If the name you are about to return matches the OFFER FROM line on the RPA, STOP — that's the buyer. Use the Property Profile owner instead.

Seller name(s) in natural First-Last order, NEVER blank. PRIORITY 1: when a Property Profile Report is provided, the 'Owner Name' and 'Owner Name 2' fields are the authoritative source — but they are in courthouse 'Last First' order and MUST be rebuilt to natural 'First Last' order. DO NOT use the 'Mail Owner Name' field even though it appears to be in the right order — it sometimes silently omits co-owners with different last names. Always rebuild from Owner Name and Owner Name 2.

REBUILD RULES:
• Single name: 'Walters Shauna' → 'Shauna Walters'. The first word is the surname; everything after is the given name(s).
• Couple sharing surname: 'Avedissian Nick & Marina' → 'Nick & Marina Avedissian'. Surname is first word; the remainder describes one or more given names joined with '&' or ','.
• With middle initial: 'Wingard Joseph A' → 'Joseph A Wingard'.
• Two Owner Name fields with same surname (e.g. Owner Name 'Wingard Joseph A' + Owner Name 2 'Wingard Susan L'): combine as 'Joseph A & Susan L Wingard'.
• Two Owner Name fields with DIFFERENT surnames (e.g. 'Avedissian Nick & Marina' + 'Derian Michael R & Rina'): rebuild each independently and join with ' & ' between them: 'Nick & Marina Avedissian & Michael R & Rina Derian'. NEVER drop a co-owner just because the surname differs.

COURTHOUSE CODES: County records sometimes append codes in parentheses like '(Te)' for trustee, '(Tr)' for trustee, '(JT)' for joint tenants, '(TC)' for tenants in common, '(Et Al)' meaning 'and others'. PRESERVE these codes in the rebuilt name in their original position relative to the person they describe. Example: 'Grinberg Benjamin (Te) & Ellen' → 'Benjamin (Te) & Ellen Grinberg'. The code stays attached to the same given name it was attached to in the source.

EDGE CASES: For names with particles like 'de la' or 'van der', or hyphenated surnames, the surname may be more than one word. Use judgment based on capitalization and common patterns — e.g. 'De La Cruz Maria' → 'Maria De La Cruz'.

PRIORITY 2 (only if no Property Profile): use MLS owner field. PRIORITY 3 (only if no profile and no MLS): use RPA paragraph 33 acceptance signatures (the actual signed/printed names, NOT the printed label like 'Owner of Record').

ENTITY SELLERS: If seller is an entity (LLC, trust, estate, corporation), copy the full entity name into seller_names. Example: seller is 'Basad LLC' → seller_names: 'Basad LLC'. Entity names do not need rebuilding since they are not in Last-First order.

PRESERVE the exact separator used in the source document for entity-vs-entity or co-owner separation — if source uses commas, use commas; if source uses '&', use '&'. Mirror the source formatting exactly. seller_names must NEVER be blank.`
      },
      seller_entity_name: { type: "string", description: "Full legal entity name if seller is a trust, LLC, estate, or corporation. Empty string if seller is an individual." },
      seller_type: { type: "string", description: "Exactly one of: Individual, Trust, LLC, Estate, Power of Attorney. Default to Individual if unclear. SIGNAL FROM PROPERTY PROFILE: county records sometimes append courthouse codes in the Owner Name field that indicate ownership form. If you see '(Tr)' or '(Te)' or 'Trustee' next to a name → seller_type is 'Trust'. If you see '(LLC)' or the name itself ends in 'LLC' → seller_type is 'LLC'. If you see 'Estate of' or '(Et Al)' alone (without a trust indicator) → consider 'Estate'. These codes from the property profile are reliable signals. If the seller name is a clear entity (e.g. 'Basad LLC', 'Smith Family Trust'), match accordingly even without explicit codes." },
      seller_signer_1: { type: "string", description: "First actual human signer on the seller side (real person, not entity name). From paragraph 33." },
      seller_signer_2: { type: "string", description: "Second human signer. Empty if only one." },
      seller_signer_3: { type: "string", description: "Third human signer. Empty if not applicable." },
      seller_signer_4: { type: "string", description: "Fourth human signer. Empty if not applicable." },
      seller_1: {
        type: "string",
        description: `First seller, split out for downstream systems that need one seller per field. ONE HUMAN OR ONE ENTITY PER SLOT.

Splitting rule for property profile sources (rebuilt from Owner Name fields):
• Single owner like 'Walters Shauna' → seller_1: 'Shauna Walters'.
• Couple sharing surname like 'Avedissian Nick & Marina' → seller_1: 'Nick Avedissian', seller_2: 'Marina Avedissian'. The '&' between two given names means TWO DISTINCT PEOPLE who happen to share a surname — they go in separate slots, each with the full surname appended.
• Owner Name + Owner Name 2 with same surname like 'Wingard Joseph A' + 'Wingard Susan L' → seller_1: 'Joseph A Wingard', seller_2: 'Susan L Wingard'.
• Two Owner Name fields with different surnames like 'Avedissian Nick & Marina' + 'Derian Michael R & Rina' → seller_1: 'Nick Avedissian', seller_2: 'Marina Avedissian', seller_3: 'Michael R Derian', seller_4: 'Rina Derian'. Up to 4 humans across all owner fields.
• Courthouse codes stay attached: 'Grinberg Benjamin (Te) & Ellen' → seller_1: 'Benjamin Grinberg (Te)', seller_2: 'Ellen Grinberg'.

ENTITIES: an entity (LLC, trust, estate, corporation) is ONE legal seller that fills exactly ONE slot regardless of how many trustees or members it has. Examples: 'Basad LLC' → seller_1: 'Basad LLC'. 'Smith Family Trust' → seller_1: 'Smith Family Trust'. The trustees who sign on behalf of the entity are captured in seller_signer_1 through seller_signer_4, NOT here.

If no Property Profile is provided, fall back to MLS or RPA paragraph 33 signatures, applying the same one-human-per-slot rule to whatever source you're using. seller_1 must NEVER be blank — at minimum the primary seller goes here.`
      },
      seller_2: { type: "string", description: "Second seller, one human or entity per slot. See seller_1 description for splitting rules. Empty string if there is only one seller." },
      seller_3: { type: "string", description: "Third seller, one human or entity per slot. See seller_1 description for splitting rules. Empty string if there are fewer than three sellers." },
      seller_4: { type: "string", description: "Fourth seller, one human or entity per slot. See seller_1 description for splitting rules. Empty string if there are fewer than four sellers." },
      trust_full_name: { type: "string", description: "Full legal trust name if seller is a trust. Empty otherwise." },
      trust_date: { type: "string", description: "Date trust was established (ISO format if known). Empty otherwise." },

      // ─── MLS ──────────────────────────────────────────────────────────────
      mls_number: { type: "string", description: "MLS Listing ID from the MLS document (e.g. 'OC25196571'). NOT the APN. Empty if no MLS provided." },
      mls_list_price: { type: "string", description: "Current list price from MLS LIST PRICE field." },
      mls_list_date: { type: "string", description: "ISO date from MLS LIST CONTRACT DATE or ON MARKET DATE." },

      // ─── BUYER AGENT — LAST PAGE OF RPA ONLY ───────────────────────────────
      buyer_agent_name: {
        type: "string",
        description: "Buyer's primary agent name. Source: ONLY the LAST PAGE of the RPA (e.g. 'PAGE 17 OF 17'), titled 'REAL ESTATE BROKERS SECTION', subsection A 'Buyer's Brokerage Firm'. The agent name is the printed name on the FIRST 'By' line under that subsection. NEVER source from: page 1 paragraph 2 (Agency Confirmation) — that section confuses brokerage DRE with agent DRE; the MLS (MLS only has seller agents); the property profile; or the BRBC (Buyer Representation Agreement is a separate document and may name a different agent than the one who actually wrote this offer). A 'By <AGENT_NAME>   DRE Lic. # <########>   Date ...' line returns the <AGENT_NAME> text. BLANK / UNREADABLE RULE: if the 'By' line is blank, the page is illegible, or you cannot clearly read an actual person's name, return an EMPTY STRING. Never guess and never echo the placeholder text from this instruction."
      },
      buyer_agent_dre: {
        type: "string",
        description: "Buyer's primary agent INDIVIDUAL DRE license number from the FIRST 'By' line in subsection A on the LAST PAGE of the RPA. This is the individual agent's DRE, NOT the brokerage's DRE (the brokerage DRE sits on a different line, next to the firm name). CRITICAL: subsection B 'Seller's Brokerage Firm' sits directly below subsection A on the same page with an identical layout. DO NOT pull this DRE from subsection B — that is the seller's agent DRE, a completely different number. The buyer agent DRE you want is on the line directly under 'A. Buyer's Brokerage Firm', e.g. 'By <AGENT_NAME>   DRE Lic. # <########>' returns the <########> digits. BLANK / UNREADABLE RULE: if the 'By' line has no DRE, the page is illegible, or you cannot clearly read an actual license number, return an EMPTY STRING. Never guess and never echo the placeholder text from this instruction."
      },
      buyer_agent_name_2: {
        type: "string",
        description: "Second buyer agent name from the SECOND 'By' line in subsection A on the LAST PAGE of the RPA. Empty string if that line is blank or unsigned. CRITICAL: if the checkbox 'More than one agent from the same firm represents Buyer' is marked (X or checked) in subsection A, then there ARE two agents and you MUST populate this field — do not leave it blank when the checkbox is marked. DO NOT pull this from subsection B (Seller's Brokerage Firm)."
      },
      buyer_agent_dre_2: { type: "string", description: "Second buyer agent's DRE on the SECOND 'By' line in subsection A. Empty if no second agent. If buyer_agent_name_2 is populated, this MUST be populated too. DO NOT pull from subsection B." },
      buyer_agent_brokerage_name: { type: "string", description: "Buyer's brokerage firm name from the 'Buyer's Brokerage Firm' line in subsection A on the LAST PAGE of the RPA. CRITICAL: subsection B 'Seller's Brokerage Firm' is directly below on the same page and has its own brokerage name (the listing brokerage) — that is NOT the buyer's brokerage. The buyer's brokerage name appears on the line that begins 'A. Buyer's Brokerage Firm'. Read the firm name printed after that label, e.g. a line reading 'A. Buyer's Brokerage Firm <FIRM_NAME>' returns the <FIRM_NAME> text. BLANK / UNREADABLE RULE: if the 'A. Buyer's Brokerage Firm' line is blank, the page is illegible, or you cannot clearly read an actual firm name on the page, return an EMPTY STRING. Never guess a brokerage name and never echo the placeholder text from this instruction." },
      buyer_agent_brokerage_dre: { type: "string", description: "Brokerage DRE on the SAME LINE as the buyer brokerage firm name in subsection A (NOT the agent's line). DO NOT pull from subsection B (Seller's Brokerage Firm) — that is the seller's brokerage DRE, a different number. The buyer brokerage DRE is on the same line as the firm named in subsection A, e.g. 'A. Buyer's Brokerage Firm <FIRM_NAME>   DRE Lic. # <########>' returns the <########> digits. BLANK / UNREADABLE RULE: if the firm line has no DRE number, the page is illegible, or you cannot clearly read an actual license number, return an EMPTY STRING. Never guess a DRE and never echo the placeholder text from this instruction." },
      buyer_agent_address: { type: "string", description: "Buyer agent OFFICE STREET ADDRESS from subsection A on the LAST PAGE of the RPA. The Address line sits between the 'By' lines and the Email line. Combine the Address + City + State + Zip into one string. CRITICAL: this field is a STREET ADDRESS, never a phone number — if you find yourself returning digits like '949-707-4400', that is a phone number and is wrong. The address line begins with the label 'Address' followed by a street, then 'City', 'State', 'Zip'. DO NOT pull from subsection B — that is the seller agent's office address. Example: source shows 'Address 23046 Avenida De La Carlota, Ste 600   City Laguna Hills   State CA   Zip 92653-1537' → return '23046 Avenida De La Carlota, Ste 600, Laguna Hills, CA 92653-1537'." },
      buyer_agent_email: {
        type: "string",
        description: "Buyer agent email from subsection A on the LAST PAGE of the RPA. The email line sits BETWEEN the Address line and the checkbox lines, and SHARES the line with 'Phone #'. The line reads: 'Email name@domain.com   Phone # (xxx) xxx-xxxx'. NEVER source from CCPA pages, broker compensation forms, advisories, the document footer, or any other 'Email' label outside subsection A. CRITICAL: subsection B (Seller's Brokerage Firm) on the same page also has an Email line — DO NOT use that one, that is the seller agent's email. The buyer agent email is in the upper half of the page under 'A. Buyer's Brokerage Firm'. Example: 'Email jack@century21ontarget.com' → return 'jack@century21ontarget.com'. CRITICAL: if you successfully extracted buyer_agent_phone, the email is on the SAME line — they appear together. Never return one without the other when an agent is filled in."
      },
      buyer_agent_phone: { type: "string", description: "Buyer agent phone from subsection A, on the SAME line as buyer_agent_email, after 'Phone #'. DO NOT pull from subsection B — that is the seller agent's phone. Example: '(562) 431-2011'." },

      // ─── SELLER AGENT ──────────────────────────────────────────────────────
      seller_agent_name: { type: "string", description: "Seller agent name. Priority: (1) MLS Listing Agent (LA) — combine with CoLA as 'LA Name / CoLA Name' if both present; (2) RPA last page subsection B 'Seller's Brokerage Firm' — the first 'By' line. Do NOT use the RPA page 1 paragraph 2 'Seller's Agent' line: in dual-agency deals its agency checkboxes muddy which agent is on which side, so the page-17 brokers section is the authoritative source. NEVER use property profile for seller agent (that's historical listing data and may be from a previous sale)." },
      seller_agent_dre: { type: "string", description: "Seller agent individual DRE. Combine as 'DRE1 / DRE2' if two listing agents. Same priority as seller_agent_name." },
      seller_agent_brokerage_name: { type: "string", description: "Seller's brokerage/listing office name. Priority: (1) MLS LO (Listing Office) — if a CoLO (Co-Listing Office) is also present AND it's a DIFFERENT brokerage than LO, combine as 'LO Name / CoLO Name'. If LO and CoLO are the same brokerage, just return the single name. (2) RPA fallback. Example with two different brokerages: LO='Berkshire Hathaway' and CoLO='Compass' → return 'Berkshire Hathaway / Compass'. Example with same brokerage on both: just 'Berkshire Hathaway'." },
      seller_agent_brokerage_dre: { type: "string", description: "Seller brokerage DRE. Priority: (1) MLS LO State License — if a CoLO State License is also present AND from a DIFFERENT brokerage, combine as 'LO_DRE / CoLO_DRE' matching the order used in seller_agent_brokerage_name. If LO and CoLO are the same brokerage, just return the single DRE. (2) RPA last page subsection B same-line-as-firm-name DRE. Example: '01317331 / 01991628'. NOT the agent's individual DRE." },
      seller_agent_address: { type: "string", description: "Seller agent office address." },
      seller_agent_email: { type: "string", description: "Primary listing agent email. Use LA EMAIL from MLS if available, otherwise Offers Email." },
      seller_agent_email_2: { type: "string", description: "Co-listing agent email (CoLA EMAIL from MLS). Empty if no co-listing agent." },
      seller_agent_phone: { type: "string", description: "Seller agent phone number." },

      // ─── AGENCY CONFIRMATION (RPA PAGE 1, PARAGRAPH 2) ────────────────────
      // WHAT THE SELLER/BUYER AGENT FIELDS ABOVE DELIBERATELY DO NOT READ.
      // Those come from the page-17 brokers section, which is where the agents
      // actually sign and is therefore right. Paragraph 2B is where the agents
      // TYPE who represents whom, and it is wrong often enough that C.A.R.
      // publishes a form (the AC) whose only job is to correct it. Keeva
      // compares these against its own verified DRE records and asks for an AC
      // when they disagree, so these fields must report paragraph 2B VERBATIM,
      // mistakes included. Never reconcile them against the brokers section.
      // 2B is four lines, each with a name, a license number and a two-way box:
      //   Seller's Brokerage Firm / Seller's Agent / Buyer's Brokerage Firm /
      //   Buyer's Agent. 2C is a separate two-box line below them.
      agency_2b_seller_firm_name: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the firm typed on the 'Seller's Brokerage Firm' line of the AGENCY CONFIRMATION. Copy it VERBATIM even if it disagrees with the page-17 brokers section or the MLS - a mismatch is the finding, not an error to fix. Empty string if the line is blank or unreadable. Do NOT source from page 17." },
      agency_2b_seller_firm_dre: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the license number on the 'Seller's Brokerage Firm' line, verbatim, digits as typed. Wrong numbers here are expected and must be reported as-is. Empty string if blank. Do NOT source from page 17." },
      agency_2b_seller_firm_role: { type: "string", description: "RPA PAGE 1 paragraph 2B, 'Seller's Brokerage Firm' line: which of the two boxes is ticked. Return exactly 'Dual' for the 'both the Buyer/Tenant and Seller/Housing Provider (dual agent)' box, 'Single' for the 'the Seller/Housing Provider' box, or an empty string if neither is ticked or you cannot tell. Never guess from whether the firms look the same." },
      agency_2b_seller_agent_name: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the name typed on the \"Seller's Agent\" line, verbatim. Two agents may share the line, slash-joined - keep both. Empty string if blank. Do NOT source from page 17 or the MLS." },
      agency_2b_seller_agent_dre: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the license number on the \"Seller's Agent\" line, verbatim. Two numbers may be slash-joined - keep both, in the order typed. Empty string if blank." },
      agency_2b_seller_agent_role: { type: "string", description: "RPA PAGE 1 paragraph 2B, \"Seller's Agent\" line: 'Dual' for the 'both the Buyer's/Tenant's and Seller's/Housing Provider's Agent (dual agent)' box, 'Single' for the \"the Seller's/Housing Provider's Agent\" box, empty string if neither." },
      agency_2b_buyer_firm_name: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the firm typed on the 'Buyer's Brokerage Firm' line, verbatim. Empty string if blank. Do NOT source from page 17." },
      agency_2b_buyer_firm_dre: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the license number on the 'Buyer's Brokerage Firm' line, verbatim. Empty string if blank." },
      agency_2b_buyer_firm_role: { type: "string", description: "RPA PAGE 1 paragraph 2B, 'Buyer's Brokerage Firm' line: 'Dual' for the 'both the Buyer/Tenant and Seller/Housing Provider (dual agent)' box, 'Single' for the 'the Buyer/Tenant' box, empty string if neither." },
      agency_2b_buyer_agent_name: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the name typed on the \"Buyer's Agent\" line, verbatim. Two agents may share the line, slash-joined - keep both. Empty string if blank. Do NOT source from page 17." },
      agency_2b_buyer_agent_dre: { type: "string", description: "RPA PAGE 1 paragraph 2B only: the license number on the \"Buyer's Agent\" line, verbatim. Two numbers may be slash-joined - keep both. Empty string if blank." },
      agency_2b_buyer_agent_role: { type: "string", description: "RPA PAGE 1 paragraph 2B, \"Buyer's Agent\" line: 'Dual' for the 'both the Buyer's/Tenant's and Seller's/Housing Provider's Agent (dual agent)' box, 'Single' for the \"the Buyer's/Tenant's Agent\" box, empty string if neither." },
      agency_2c_seller_multiple: { type: "string", description: "RPA PAGE 1 paragraph 2C, 'More than one Brokerage represents': whether the Seller box is ticked. Return 'Yes', 'No' for present-and-unticked, or an empty string if paragraph 2C does not appear on this form (it is new in the 12/25 revision) or you cannot tell. An unticked box is a real finding - report 'No', not empty." },
      agency_2c_buyer_multiple: { type: "string", description: "RPA PAGE 1 paragraph 2C, 'More than one Brokerage represents': whether the Buyer box is ticked. Return 'Yes', 'No' for present-and-unticked, or an empty string if 2C is absent from this form or you cannot tell." },
      // RPA PARAGRAPH 33B AND THE 33D SIGNER BLOCK, VERBATIM (Megan, 2026-12-03): the RPA prints beside 33B
      // that a completed paragraph means no RCSD is required; Keeva marks the RCSD-S N/A only when every part is there.
      seller_33b_entity_box: { type: "string", description: "RPA paragraph 33 (ACCEPTANCE), item 33B 'ENTITY SELLERS': the checkbox just before the words 'ENTITY SELLERS'. Return exactly 'checked' or 'unchecked' as the BOX itself reads; empty string if you cannot see paragraph 33. Never infer it from whether the seller is an entity. Paragraph 33 only; never paragraph 32 (the buyer's)." },
      seller_33b2_entity_name: { type: "string", description: "RPA paragraph 33B(2) 'Full entity name' line: VERBATIM as typed. Empty string if the line is blank or unreadable. Paragraph 33 only; never paragraph 32, never the property profile." },
      seller_33b4b_signers: { type: "string", description: "RPA paragraph 33B(4)(B) 'The name(s) of the Legally Authorized Signer(s) is/are:' line(s): VERBATIM, several names joined with ', '. Empty string if blank. Paragraph 33 only." },
      seller_33d_signed: { type: "string", description: "RPA paragraph 33D SELLER SIGNATURE(S): is there a signature MARK (handwritten, or a DocuSign adopted signature) on the first '(Signature) By,' line? Return 'Yes' or 'No'; empty string if unreadable. The mark itself, never the typed 'Printed name of SELLER' line." },
      seller_33d_signer_printed: { type: "string", description: "RPA paragraph 33D, first signer block: the 'Printed Name of Legally Authorized Signer' line, VERBATIM. Empty string if blank." },
      seller_33d_title: { type: "string", description: "RPA paragraph 33D, first signer block: the 'Title, if applicable' line, VERBATIM. Empty string if blank." },
      seller_33d_date: { type: "string", description: "RPA paragraph 33D, first signer block: the 'Date' beside that signature, VERBATIM as written. Empty string if blank." },

      // ─── ESCROW / TITLE / HOA ─────────────────────────────────────────────
      escrow_company: { type: "string", description: "Escrow holder/company from RPA paragraph 3Q(7) 'Escrow Holder:' field. May be 'Seller's Choice' or 'Buyer's Choice' if not yet selected." },
      escrow_officer_name: { type: "string", description: "Named escrow officer if specified. Empty if not yet assigned." },
      title_company: { type: "string", description: "Title company from RPA paragraph 3Q(8). May be 'Seller's Choice' if same as escrow." },
      hoa_fee: { type: "string", description: "Monthly HOA fee if disclosed. Empty if not applicable or not disclosed." },
      hoa_name: { type: "string", description: "HOA name if disclosed. Empty if not applicable." }
    };

module.exports = { FIELDS };
