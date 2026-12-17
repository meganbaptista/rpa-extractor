// netlify/functions/lib/email-triage.js
//
// WHAT GOES IN THE EMAIL TO THE LISTING SIDE, AND HOW IT READS (Megan,
// 2026-12-02, after a past deal's 16-bullet email: "this response in
// general is PSYCHOTIC"). The audit is untouched and still finds everything.
// This step only decides what is ASKED, groups it, and writes it.
//
//   1. TRIAGE every finding: MUST ASK (two forms disagreeing, a form against a
//      document in the package, a blank that applies, a Yes nothing explains,
//      anything legally material: permits, unpermitted work, liens or payments
//      owed, defects, solar leases or PPAs), HOLD BACK (MLS mismatches, minor
//      wording, a question the seller answered by pointing elsewhere, and
//      everything the audit already routed to the check list), IGNORE (her
//      never-chase rules, already applied before this step). Held items are
//      kept with the deal, never deleted; those that ask a person to check or
//      confirm something are "Needs a human glance".
//   2. GROUP the must-asks by FORM (TDS, SPQ, SOLAR ...), in question order
//      (Megan, 2026-12-11; by topic before that, which split one form's items
//      over several headings); one bullet per fix, two forms that must match
//      as ONE bullet.
//   3. At most 5 TOPICS, ranked; the rest held back, and the summary says so.
//   4. WRITTEN in her voice (greeting, one-line thanks, lead-in, the topics,
//      "Let me know if any of these don't apply. Thanks!"), never mentioning
//      AI, automation, an audit or a review. Checked after writing; a result
//      that fails is never used, and the draft says its wording needs editing
//      and WHY (2026-12-11: 12 of 15 drafts had quietly gone out in the backup
//      wording). `node checks/email-wording-log.js` lists every draft's outcome.
//   5. A SUMMARY above the draft, in the red box she deletes before sending.
//   6. Drafts only: nothing here sends anything.

const MAX_TOPICS = 5;
/*
  HER VOICE (Megan, 2026-12-02): warm, friendly, professional, "girly
  professional": upbeat, kind and polished, never stiff or robotic. Opens
  "Hi Jeremy! Thank you so much for sending these over.", closes "Thanks so
  much, I really appreciate it!" then Megan (added by the caller). At most two
  exclamation points, no emojis, no "kindly", "per the form", "please have the
  seller", and never "need" (her standing rule, 2026-11-20: "it sounds needy").
*/
const SIGN_OFF = 'Thanks so much, I really appreciate it!';
const LEAD_IN = "Just a few things we're still missing:";
const MISSING = 'Still outstanding';
/*
  ADDENDUM NAMES AS A PERSON WRITES THEM (Megan, 2026-12-02: "I don't like
  writing 'Addendum No. ONE' because no human writes like that"): "Addendum
  No. ONE (to TDS & SPQ)" -> "Addendum 1", "ADDENDUM No. 2" -> "Addendum 2".
*/
const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
function humanAddendum(text) {
  return String(text || '')
    .replace(/\baddendum\s+(?:no\.?|number|#)\s*([a-z]+|\d+)\b(\s*\((?:to|for)\s[^)]*\))?/gi, (m, n) => `Addendum ${WORD_NUM[String(n).toLowerCase()] || n}`)
    .replace(/\bADDENDUM\b/g, 'Addendum');
}
/** Her opener: "Hi Jeremy! Thank you so much for sending these over. Just a few things we're still missing:" */
const openerFor = (firstName) => `Hi${firstName ? ` ${firstName}` : ' there'}! Thank you so much for sending these over. ${LEAD_IN}`;

const MATERIAL = /\b(permit\w*|unpermitted|lien\w*|payments?|owe[ds]?|owing|ppa|power purchase|leased?|financ\w*|defects?|broken|leak\w*|damage\w*|not (?:in )?(?:operating|working)|mold|crack\w*|foundation|roof)\b/i;
const MLS = /\bmls\b/i;
const POINTED_ELSEWHERE = /\b(see (?:paragraph|section|the ppa|attached|addendum)|refer(?:s|red)? to|per the (?:ppa|lease|agreement)|obligations under)\b/i;
// What a seller writes when a question cannot be answered until after the sale (plain facts, seller_wrote).
const NOT_YET = /\b(?:after|at|upon|until)\s+(?:the\s+)?(?:close\s+of\s+escrow|closing|close|coe)\b|\bnot\s+(?:yet\s+)?(?:connected|activated|installed|energized|in\s+service)\b|\bwill\s+(?:be\s+)?(?:activate|activated|connect|connected|install|installed)\b/i;
/** The finding names a DIFFERENT form it disagrees with (not its own explanation, not a report or the MLS). */
const conflictsWithOtherForm = (f) => {
  const norm = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');
  const other = norm(f && f.other_form);
  return Boolean(other) && other !== norm(f && f.form) && !/\bMLS\b|REPORT|PROFILE|INSPECTION/.test(other);
};
/*
  A FINDING THAT RESTS ON A REPORT, NOT A FORM (standing rule 9): its evidence
  is an inspection, termite, roof, sewer, geotechnical or other report, an
  invoice or estimate, a permit record, the MLS or a property profile, rather
  than another disclosure form or the seller's own addendum / overflow page.
*/
const REPORT_DOC = /\b(report|inspection|inspector|invoice|estimate|proposal|termite|wood destroying|permit\s+(?:record|history|detail)|mls|property\s+profile|appraisal|survey|geotech\w*|methane|warranty|nhd)\b/i;
// A C.A.R. form that LISTS reports (the Receipt for Reports, TDS Section I) is a form: its contents are a form's answer.
const FORM_DOC = /\b(addendum|overflow|explanation|questionnaire|statement|tds|spq|avid|sbsa|fhds|solar|advisory|disclosure\s+form|receipt\s+for\s+reports|rfr)\b/i;
const REPORT_SOURCE = /\b(?:inspection|inspector'?s?|termite|pest|roof(?:ing)?|sewer|plumbing|geotechnical|methane|appraisal|home\s+warranty|nhd)\s+(?:report|findings|notes?|states|recommends|invoice)\b|\bthe\s+(?:report|inspector|invoice|estimate)\s+(?:states|notes|shows|says|recommends|lists|found)\b|\b(?:invoice|estimate|work\s+order|permit\s+record)s?\s+(?:shows?|states?|lists?)\b/i;
const restsOnReportOnly = (f) => {
  if (!f || !['answer_contradicts_package', 'explanation_unclear', 'detail_incomplete', 'verify_mismatch'].includes(f.issue)) return false;
  if (f.fixed_line) return false;
  const doc = String(f.document || '').trim();
  if (doc) return REPORT_DOC.test(doc) && !FORM_DOC.test(doc);
  if (String(f.other_form || '').trim() && !REPORT_DOC.test(String(f.other_form))) return false;
  return REPORT_SOURCE.test(String(f.reason || ''));
};
const GLANCE = /\b(check|confirm|verify|look at|spot-?check|before requesting|make sure)\b/i;

const txt = (f) => `${(f && f.form) || ''} ${(f && f.item) || ''} ${(f && f.reason) || ''} ${(f && f.other_form) || ''} ${(f && f.document) || ''}`;
const ref = (f) => [f && f.form, f && f.item].filter(Boolean).join(' ').trim();

/*
  A BLANK TDS SECTION III IS ALWAYS ASKED (Megan, 2026-12-11: "always ask for a
  blank TDS Section III to be marked"; first said 2026-10-09). It is the listing
  agent's own section: one of its three boxes must be checked. It was held as
  "a small discrepancy". Only when the boxes are said to be blank: a claim that
  page 3 is not in the package is not this (Megan, 2026-12-02), and a scan the
  reads disagree on goes to a person before it gets here.
*/
const SECTION_III_LINE = 'TDS Section III (Agent\'s Inspection Disclosure): none of the boxes are checked. Could the listing agent check one (usually "See attached AVID")?';
const isBlankSectionIII = (f) => {
  if (!f || !/^tds$/i.test(String(f.form || '').trim()) || !/\bsection\s*(?:iii|3)\b|^iii$/i.test(String(f.item || '').trim())) return false;
  const why = String(f.reason || '');
  if (/\bpages?\b[^.;]{0,60}\b(?:not|missing|only)\b|\bonly\b[^.;]{0,20}\bpages?\b|\bnot\s+(?:included|in the package)\b/i.test(why)) return false;
  return f.issue === 'unanswered' || /\b(?:none|no|neither|not|blank|empty|unchecked|unmarked|incomplete)\b/i.test(why);
};

/** One finding: 'must' or 'hold', with the reason a held one is held. */
function bucketOf(f) {
  if (!f) return ['hold', ''];
  if (f.fixed_line) return ['must', ''];
  if (f.route !== 'glance' && isBlankSectionIII(f)) return ['must', ''];
  // Routed to a person by a rule before this one (a date after signing, 2026-12-03).
  if (f.route === 'glance') return ['glance', f.route_why || 'check before asking'];
  if (MLS.test(txt(f)) && !/\b(SPQ|TDS)\b/.test(String(f.other_form || ''))) return ['auto', 'an MLS mismatch: never asked'];
  /*
    TWO FORMS THAT CONFLICT GO TO A PERSON (Megan, 2026-12-03, as a general
    rule: "When a seller explains an item, hold it. When two forms conflict,
    send it to the glance list"; two forms contradicting each other "deserves a
    person's eye but isn't a clean question for the listing agent"). A CLEAN
    question is one with a fix the other form proves ("should be Yes": the TDS
    spa box when the SPQ lists a spa heater, a Yes explained only on the other
    form), and those stay asks, as her earlier corrections sent them. Two forms
    that disagree with no fix the review can name (which one is wrong?) are a
    glance, never an ask. A fixed-wording ask (the ADU header box) is above.
  */
  if (f.issue === 'answer_contradicts_package' && conflictsWithOtherForm(f) && !String(f.should_be || '').trim()) return ['glance', 'two forms disagree: confirm which is right before asking'];
  if (f.issue === 'yes_no_explanation' && POINTED_ELSEWHERE.test(String(f.reason || '')) && Number(f.pass_total || 0) >= 2 && !(Number(f.pass_count || 0) * 2 > Number(f.pass_total || 0)))
    return ['hold', 'the seller answered it by pointing to another document'];
    // A checked box with its own detail left blank is asked (Megan, two past deals, 2026-11-24: "220V with no location"; tests/deals).
  if (f.issue === 'detail_incomplete' && /\b(left\s+)?blank\b|\bnot\s+(filled|given|stated|provided)\b|\bno\s+location\b/i.test(txt(f))) return ['must', ''];
  if ((f.issue === 'explanation_unclear' || f.issue === 'detail_incomplete') && !MATERIAL.test(txt(f))) return ['auto', 'an explanation is there; it just could say more: never asked'];
  /*
    STANDING RULE 9 (Megan, 2026-12-03): the email asks the listing agent to fix
    a disclosure ONLY when a form is unanswered, unsigned, or contradicts another
    form on the same fact. Never for details buried in inspection or seller
    reports, wording style, or "could be more complete": "Humans fill these out,
    and small imperfections are fine." A report detail that looks important goes
    to "Needs a human glance" at most; a "could say more" on something material
    too. (Blank answers and missing signatures are decided below and still asked.)
  */
  if (restsOnReportOnly(f)) return ['glance', 'a detail from a report, not a form: a person decides; never asked'];
  if (f.issue === 'explanation_unclear' || (f.issue === 'detail_incomplete' && !/\b(left\s+)?blank\b|\bnot\s+(filled|given|stated|provided)\b|\bno\s+location\b/i.test(txt(f)))) return ['glance', 'an explanation is there; it could say more: a person decides; never asked'];
  // A seller form left unsigned is always asked, whatever the review called it ("the TDS and its addendum are not signed" was held as minor; tests/deals).
  if (/\b(not|never)\s+(been\s+)?(signed|dated|initialed)\b|\bunsigned\b|\bsignature\b[^.;]{0,30}\b(missing|blank|absent)\b/i.test(txt(f))) return ['must', ''];
  /*
    A BOX LEFT BLANK WITH A POINTER WRITTEN IN ITS PLACE ("See explanation
    below", "see attached") is answered by that explanation, not blank (Megan,
    2026-12-03: a SOLAR 4A with "See explanation below" was removed from her
    email). Held, so it still shows in the red box.
  */
  if (f.issue === 'unanswered' && /\bsee\s+(?:the\s+)?(?:explanation|below|above|attached|addendum)\b/i.test(`${f.reason || ''} ${f.seller_wrote || ''}`)) return ['hold', 'the seller wrote where the answer is instead of checking a box'];
  /*
    A BLANK THE SELLER EXPLAINED CANNOT BE ANSWERED YET (plain facts, Megan
    2026-12-03: a new home's solar net-metering question left blank under "After
    Close of Escrow buyer will activate the system" - "fair that they left those
    blank"). The review reports what the seller wrote (seller_wrote); when it
    says the thing happens after close or is not connected/activated/installed
    yet, the blank is held, never asked.
  */
  if (f.issue === 'unanswered' && NOT_YET.test(String(f.seller_wrote || ''))) return ['hold', 'the seller wrote why it cannot be answered yet'];
  /*
    BLANK ANSWERS ARE ALWAYS ASKED, whatever the review called them (5132
    A past deal, 2026-12-02: FHDS 2C(4), (5), (6) "left blank; please answer" was
    held as "a small discrepancy"; Megan: "it also missed these blank
    responses", and she sent "2C (4) - (6), (11), (12): missing responses").
    NOT "page N is missing": the same review said TDS page 3 was not in the
    package while reading its signature lines, and Megan did not ask it.
  */
  if (/\b(left blank|are blank|is blank|not answered|unanswered|neither (the )?yes nor (the )?no|no (box|answer) is (checked|marked))\b/i.test(txt(f))) return ['must', ''];
  if (f.issue === 'unanswered' || f.issue === 'yes_no_explanation' || f.issue === 'answer_contradicts_package'
    || f.issue === 'explanation_misplaced' || f.issue === 'seller_signature_missing' || f.issue === 'entity_signer'
    || MATERIAL.test(txt(f))) return ['must', ''];
  return ['hold', 'a small discrepancy with no buyer impact'];
}

/** The group a must-ask belongs to: its form. A fixed line goes under the form it names ("SPQ Top of page ..."). */
function topicOf(f) {
  const named = f.fixed_line && String(f.fixed_line).match(/^(TDS|SPQ|ESD|FHDS|SOLAR|LPD)\b/);
  return named ? named[1] : String(f.form || 'Other').trim().toUpperCase();
}

/** Question order inside a form: the top of page 1, the numbered or lettered questions, then signatures. */
function orderOf(f) {
  const item = String(f.item || '').trim();
  if (/signature|signed/i.test(item)) return 9e6;
  const roman = item.match(/^(?:section\s+)?(I{1,3}|IV|V)\b\s*([A-D])?/);
  if (roman && !f.fixed_line) return 1e4 * ({ I: 1, II: 2, III: 4, IV: 5, V: 6 })[roman[1]] + (roman[2] ? roman[2].charCodeAt(0) : 0);
  const tds = item.match(/^([A-D])\s*(\d+)?/);
  if (tds && !f.fixed_line && /^TDS$/i.test(String(f.form || ''))) return 2e4 + tds[1].charCodeAt(0) + Number(tds[2] || 0) / 100;
  const n = item.match(/^(\d+)\s*([A-Z])?\s*(?:\((\d+)\))?/i);
  if (n && !f.fixed_line) return 1e5 * Number(n[1]) + 100 * (n[2] ? n[2].toUpperCase().charCodeAt(0) : 0) + Number(n[3] || 0);
  return 0;
}
/** Headings in the email: missing forms, versions, TDS, SPQ, then the rest as ranked. */
const HEADING_ORDER = [MISSING, 'Current versions', 'TDS', 'SPQ'];
const headingAt = (name) => { const i = HEADING_ORDER.indexOf(name); return i < 0 ? HEADING_ORDER.length : i; };

/** Where a topic ranks (lower first): missing forms, legally material, a contradiction, a blank, the rest. */
function rankOf(name, items) {
  if (name === MISSING) return 0;
  if (name === 'Current versions') return 1;
  if (items.some((f) => MATERIAL.test(txt(f)) || isBlankSectionIII(f))) return 2;
  if (items.some((f) => f.issue === 'answer_contradicts_package')) return 3;
  if (items.some((f) => f.issue === 'unanswered')) return 4;
  return 5;
}

/**
 * The email's content, decided: topics (at most 5) with their findings, what is
 * held back and what needs a glance. `flags` are the findings the audit would
 * have sent; `verify` what it already routed to the check list.
 */
function triage({ flags = [], verify = [], stillNeeded = [], outdated = [], autoNotes = [] } = {}) {
  const held = [];
  const glance = [];
  // Approved rules (Megan, 2026-12-02, on trial): resolved without a person, counted in the red box, kept in the saved record.
  const auto = [...autoNotes];
  let attachments = 0;
  const must = [];
  const seen = new Set();
  for (const f of flags) {
    if (!f) continue;
    // Her never-chase rule (2026-11-24): nothing is asked off the earthquake statement, its own answers or another form read against it.
    if (/earthquake risk disclosure|earthquake (?:hazards? )?(?:statement|disclosure)/i.test(`${f.form || ''} ${f.other_form || ''} ${f.document || ''}`)) continue;
    // A fixed line is ONE ask whichever form raised it (the ADU header box on the TDS and the SPQ printed twice; tests/deals).
    const key = (f.fixed_line ? `FIXED|${f.fixed_line}` : `${ref(f)}|${f.issue}`).toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const [b, why] = bucketOf(f);
    if (b === 'must') must.push(f);
    else if (b === 'auto') auto.push({ item: ref(f) || 'Item', why, detail: String(f.reason || '').trim() });
    else if (b === 'glance') glance.push({ item: [ref(f), f.route !== 'glance' && f.other_form ? `vs ${String(f.other_form).trim()}` : ''].filter(Boolean).join(' ') || 'Item', why: `${String(f.reason || '').trim().replace(/\.?$/, '.')} ${why.charAt(0).toUpperCase()}${why.slice(1)}${/[.!?]$/.test(why) ? '' : '.'}` });
    else held.push({ item: ref(f) || 'Item', why, detail: String(f.reason || '').trim() });
  }
  // What the audit already routed to the check list: a glance when it asks a person to check, else held.
  const sheets = new Map();
  for (const v of verify) {
    if (!v) continue;
    // NOT THE SFLS square-footage note (Megan, 2026-10-12: "we can take off the SFLS red notes"; the old box skipped it, the rewrite forgot, 100 Example Ave 2026-12-02).
    if (/^\s*sfls\b|square\s+footage/i.test(String(v.item || ''))) continue;
    if (v.auto) {
      if (v.auto === 'attachment') { attachments++; auto.push({ item: String(v.item || 'Item').trim(), why: 'cites an attachment that is not in the package: never asked' }); } else auto.push({ item: String(v.item || 'Item').trim(), why: v.auto });
      continue;
    }
    if (v.kind === 'addendum') {
      const sheet = String(v.sheet || "the seller's explanations sheet").replace(/\s*\([^()]*\)\s*\)?$/, '').trim();
      sheets.set(sheet, [...(sheets.get(sheet) || []), [v.form, v.sub].filter(Boolean).join(' ')]);
      continue;
    }
    const note = String(v.short || v.note || '').trim();
    // The first sentence, never cut after "No." ("Addendum No. ONE" left "SPQ 8A: Addendum No.", 100 Example Ave, 2026-12-02).
    // A possible addendum match keeps its whole line, Megan's wording: <doc> says '<quote>'. Confirm it covers this. (2026-12-02)
    const whole = /confirm it covers this\.?$/i.test(note);
    const first = whole ? note : note.split(/(?<!\b(?:No|Nos|Sec|St|Dr|Ave|approx|e\.g|i\.e|vs)\.)(?<=[.!?])\s+(?=[A-Z])/)[0] || note;
    const cap = whole ? 320 : 200;
    const shown = humanAddendum(first);
    const line = { item: String(v.item || 'Item').trim(), why: shown.length > cap ? `${shown.slice(0, cap - 3).trim()}...` : shown };
    if (GLANCE.test(note)) glance.push(line);
    else held.push(line);
  }
  // Rule 4: explained on a numbered addendum entry, never asked; recorded, not shown.
  for (const [sheet, refs] of sheets) auto.push({ item: [...new Set(refs)].join(', '), why: `explained on ${humanAddendum(sheet)}: never asked` });

  const groups = new Map();
  if (stillNeeded.length) groups.set(MISSING, stillNeeded.map((name) => ({ form: name, item: '', issue: 'missing_form', reason: `${name} is still outstanding` })));
  if (outdated.length) groups.set('Current versions', outdated.map((o) => ({ form: o.name, item: '', issue: 'outdated', reason: `we have ${o.received}, the current version is ${o.current}` })));
  for (const f of must) {
    const t = topicOf(f);
    groups.set(t, [...(groups.get(t) || []), f]);
  }
  let topics = [...groups.entries()].map(([name, items]) => ({ name, items })).sort((a, b) => rankOf(a.name, a.items) - rankOf(b.name, b.items));
  let trimmed = false;
  if (topics.length > MAX_TOPICS) {
    trimmed = true;
    for (const t of topics.slice(MAX_TOPICS)) for (const f of t.items) held.push({ item: ref(f) || t.name, why: `past the ${MAX_TOPICS}-topic limit for one email` });
    topics = topics.slice(0, MAX_TOPICS);
  }
  topics.sort((a, b) => headingAt(a.name) - headingAt(b.name));
  for (const t of topics) if (headingAt(t.name) > 1) t.items.sort((a, b) => orderOf(a) - orderOf(b));
  return { topics, held, glance, trimmed, auto, attachments };
}

const STYLE = `You write the body of an email from Megan, a California transaction coordinator, to the listing
agent about their seller's disclosures. Her voice: warm, friendly and professional, a TC who is good at her job
and nice to work with. Upbeat, kind and polished ("girly professional"), never stiff, robotic or like a form. It
is also a checklist the person making the corrections can tick off.

FORMAT, exactly (Markdown):
Hi {first name}! Thank you so much for sending these over. ${LEAD_IN}

**<heading>**
- <one short ask>
- <one short ask>

**<next heading>**
- ...

${SIGN_OFF}

EXAMPLE OF THE VOICE (match this tone; the content always comes from the findings given):
Hi Jeremy! Thank you so much for sending these over. ${LEAD_IN}

**${MISSING}**
- NHD Statement
- LA AVID
- Earthquake Booklet receipt

**TDS**
- C12: The matching question SPQ 14A mentions the monthly HOA dues. Should this be Yes so the two forms match?

**SPQ**
- 7C: marked Yes for ongoing maintenance, but the addendum doesn't say what the service is. Could the seller let us know what it covers?
- 7D: painting in the last 12 months is marked Yes with no details. Would you mind asking the seller what was painted and when?

${SIGN_OFF}

RULES
- One bold heading per topic given, in the order given, with the heading exactly as given, and no others.
- Forms still missing go under "${MISSING}", one per bullet, by "form" name only, the way a person would write it.
  When a form has a "note" that asks the agent to do or check something, add it in a few plain words in the same
  bullet ("SFLS, or just let us know if your brokerage doesn't require it"). Leave out a note that only spells out
  the form's name.
- One plain ask per bullet, short: what is off, then a friendly ask. Name the question number (7C, 8E, SOLAR 3B(2))
  so it is easy to find; under a form heading like "SPQ" the number alone is fine, said once per bullet.
  For TDS Section II A, name both ("II A, sprinklers"), never just "II A".
- Say what to change, not how it was worked out. Evidence is a few words at most ("the addendum mentions new
  irrigation"), never a quote or a retelling of the question or the answer.
- Questions in one form with the same problem and the same fix share one bullet ("7F(1) and 8E(2): Yes and No are
  both marked"). "14A to 14F" only when every letter in between is in the findings.
- Sound like a real person asking for help: "Could you ask the seller to...", "Would you mind...", "Could the
  seller let us know...". Vary the phrasing from bullet to bullet.
- Two findings that are the same fix on two forms (two forms that must match) are ONE bullet naming both.
- Use every finding given; never add one, and never ask for a document or detail the finding does not ask for.
- At most TWO exclamation points in the whole email: the one in the opener and the one in the closing line. None
  in the bullets. No emojis.
- Never write: "need" (any form: needs, needed), "kindly", "per the form", "please have the seller", legal
  wording, "Could you update it to Yes?" more than once.
- Name an addendum the way a person would: "Addendum 1" or "the addendum", never "Addendum No. ONE".
- No dashes inside sentences.
- Never mention AI, automation, an audit, a review, a system or a checklist.
- A finding with "should_be" is asking for that answer: suggest it ("Should this be Yes?", "recommend revising to
  "Yes""), never order it, and vary how.
- A finding with "matching_question" names that question in these words, "The matching question SPQ 14A mentions
  ..." (with the question it gives), never just "the SPQ mentions ...".
- A finding with "use_wording" is written with that meaning, in one short bullet.`;

// Words ABOUT US, not about the house: "automatic garage door opener" and "automated irrigation" are the seller's (2026-12-11).
const BANNED = /\b(AI|A\.I\.|[Aa]utomation|[Aa]utomatically (?:generated|flagged|checked|sent)|[Aa]utomated (?:email|message|check|process|review|tool|report)\w*|audit\w*|reviewed|review process|system[- ]generated|checklist)\b/;
/** Her voice, never (2026-12-02): stiff or form-like wording, and "need" (2026-11-20). */
const BANNED_VOICE = /\b(kindly|per the form|please have the seller|need|needs|needed|needing|pursuant|herein|aforementioned)\b/i;
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

/*
  A LIST LINE'S SHORT NAME (Megan, 2026-12-11). The compliance list's lines carry
  notes: "SFLS - If your brokerage does not require this form, please email us
  confirming this", "BIE (Buyer inspection elections)", "FHDS w. Boxes Checked in
  Sec 2 ...". The check wanted the whole line word for word, while banning the
  dash in it, so a good email could never pass. The name is what comes before
  the note; the note goes to the writer separately.
*/
function formParts(label) {
  const full = String(label || '').trim();
  const m = full.match(/^(.{2,}?)(?:\s+[-\u2013\u2014]\s+|\s*[(:;,]\s*|\s+w(?:\.|\/|ith\b)\s*)(.+)$/i);
  if (!m) return { name: full, note: '' };
  return { name: m[1].trim(), note: m[2].replace(/^[^(]*\)$/, (x) => x.slice(0, -1)).trim() };
}
const wordsOf = (t) => String(t || '').toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) || [];
const stem = (w) => (w.length > 6 ? w.slice(0, 6) : w.replace(/s$/, ''));
/** Is this missing form named in one of the bullets? By its short name, in any order, "RCSD-S for the trust" included. */
function formNamed(label, bullets, twins) {
  const { name, note } = formParts(label);
  const want = wordsOf(name).map(stem);
  const noteWords = wordsOf(note).filter((w) => w.length > 4).map(stem);
  return bullets.some((b) => {
    const have = new Set(wordsOf(b).map(stem));
    if (!want.every((w) => have.has(w))) return false;
    // Two list lines for one form ("TDS", "TDS - TRIPLEX: ..."): the one with a note is told apart by it.
    if (twins && noteWords.length && !noteWords.some((w) => have.has(w))) return false;
    // The agent is asked to answer this one, so it may not be dropped.
    return !/\bbrokerage does not require\b/i.test(note) || /brokerage/i.test(b);
  });
}

/** Every question code a text names, runs and ranges spelled out: "14A to 14F", "14A-F", "2C(4) to (6)", "C2, C12". */
function codesNamed(text) {
  const t = String(text || '').replace(/(\d[A-Z])\s+\((\d+)\)/g, '$1($2)');
  const codes = new Set();
  const ranged = new Set();
  for (const m of t.matchAll(/(?<![A-Za-z0-9])(\d{1,2}[A-Z]?|[A-D]\d{1,2})(\(\d+\))?(?![A-Za-z0-9])/g)) { codes.add(m[1]); if (m[2]) codes.add(m[1] + m[2]); }
  const to = '\\s*(?:-|to|through|thru)\\s*';
  for (const m of t.matchAll(new RegExp(`(?<![A-Za-z0-9])(\\d{1,2})([A-Z])${to}(?:\\1)?([A-Z])(?![A-Za-z0-9])`, 'g'))) {
    for (let c = m[2].charCodeAt(0); c <= m[3].charCodeAt(0); c++) ranged.add(`${m[1]}${String.fromCharCode(c)}`);
  }
  for (const m of t.matchAll(new RegExp(`(?<![A-Za-z0-9])([A-D])(\\d{1,2})${to}\\1?(\\d{1,2})(?![A-Za-z0-9])`, 'g'))) {
    for (let n = Number(m[2]); n <= Number(m[3]); n++) ranged.add(`${m[1]}${n}`);
  }
  for (const m of t.matchAll(/(?<![A-Za-z0-9])(\d{1,2})[A-Z]((?:\s*(?:,\s*and|,|and|&)\s*[A-Z](?![A-Za-z0-9]))+)/g)) for (const l of m[2].match(/[A-Z]/g)) codes.add(m[1] + l);
  for (const m of t.matchAll(/(?<![A-Za-z0-9])(\d{1,2}[A-Z])\((\d+)\)((?:\s*(?:,\s*and|,|and|&|-|to|through)\s*\(\d+\))+)/g)) {
    let last = Number(m[2]);
    for (const p of m[3].matchAll(/(,\s*and|,|and|&|-|to|through)\s*\((\d+)\)/g)) {
      const n = Number(p[2]);
      if (/^(-|to|through)$/.test(p[1])) for (let k = last + 1; k <= n; k++) ranged.add(`${m[1]}(${k})`); else codes.add(`${m[1]}(${n})`);
      last = n;
    }
  }
  for (const c of ranged) codes.add(c);
  return { codes, ranged };
}

/*
  THE MATCHING QUESTION BY NAME (Megan, 2026-12-16). When a TDS question and an
  SPQ question that go together disagree, the ask names the other form's
  question, "The matching question SPQ 16A mentions ...", never just "the SPQ
  mentions ...", so the agent can turn straight to it. Only question against
  question, with the other one's number in the review's own finding: a TDS
  Section II A box or Section II B is not a question with a twin.
*/
const QUESTION = { TDS: 'C\\s*\\.?\\s*\\d{1,2}', SPQ: '\\d{1,2}\\s*[A-Z](?:\\s*\\(\\s*\\d+\\s*\\))?' };
const citedRx = (form) => new RegExp(`\\b${form}\\s*(?:section\\s+)?(?:II\\s*)?(?:(?:item|question)\\s+)?(${QUESTION[form]})(?![A-Za-z0-9])`, 'i');
/** The other form's question this finding disagrees with ("SPQ 16A"), or ''. */
function matchingQuestion(f) {
  if (!f || f.fixed_line || f.issue !== 'answer_contradicts_package' || !/^(yes|no)$/i.test(String(f.should_be || '').trim())) return '';
  const form = String(f.form || '').trim().toUpperCase();
  const other = { TDS: 'SPQ', SPQ: 'TDS' }[form];
  if (!other || !new RegExp(`\\b${other}\\b`, 'i').test(String(f.other_form || ''))) return '';
  if (!new RegExp(`^(?:II\\s*)?${QUESTION[form]}$`, 'i').test(String(f.item || '').trim())) return '';
  const m = citedRx(other).exec(String(f.other_form || '')) || citedRx(other).exec(String(f.reason || ''));
  return m ? `${other} ${m[1].replace(/[\s.]+/g, '').toUpperCase()}` : '';
}
/** Wording only: a matching question the email does not call by name. */
function matchingProblem(text, topics) {
  const said = String(text || '').replace(/\s+/g, ' ').toUpperCase();
  for (const t of topics) {
    for (const f of t.items) {
      const q = matchingQuestion(f);
      if (q && !said.includes(`MATCHING QUESTION ${q}`)) return `${ref(f)} does not say "the matching question ${q}"`;
    }
  }
  return '';
}

const LABEL_FILLER = new Set(['the', 'and', 'for', 'box', 'boxes', 'page', 'line', 'form', 'section', 'top', 'seller', 'disclosure', 'attachment', 'header', 'near', 'paragraph', 'item']);
/** How a finding may be named: its question codes (all of them), or, with none, any telling word of its label. */
function namesFor(f) {
  const item = String(f.item || '').trim();
  if (f.fixed_line) return /dwelling unit/i.test(f.fixed_line) ? { words: ['dwelling', 'adu', 'jadu'] } : { codes: [], words: [] };
  if (/signature/i.test(item)) return { words: ['sign'] };
  const section = item.match(/^section\s+([IVX]+|\d+)\b/i);
  if (section) return { section: section[1].toUpperCase() };
  // "II A 220 Volt Wiring", "B Foundation": the section letter is shared by many items, so the item itself must be named.
  const shared = item.match(/^(?:[IVX]+\s*[A-D]?|[A-D])\s+(?=[A-Za-z0-9])/);
  const label = shared ? item.slice(shared[0].length) : item;
  if (!shared) {
    const codes = item.replace(/(\d[A-Z])\s+\(/g, '$1(').match(/(?<![A-Za-z0-9])(?:\d{1,2}[A-Z]?|[A-D]\d{1,2})(?:\(\d+\))?(?![A-Za-z0-9])/g);
    if (codes && /^\W*(?:[A-D]?\d)/.test(item)) return { codes };
  }
  return { words: wordsOf(label).filter((w) => w.length > 2 && !LABEL_FILLER.has(w)) };
}

/** Why a written body is not usable, or '' when it is. */
function checkBody(body, topics) {
  const text = String(body || '');
  if (!text.trim()) return 'empty';
  const headings = (text.match(/^\s*\*\*[^*\n]+\*\*\s*$/gm) || []).length;
  if (headings !== topics.length) return `${headings} bold headings for ${topics.length} topics`;
  const banned = text.match(BANNED);
  if (banned) return `mentions AI, an audit, a review or a checklist ("${banned[0]}")`;
  if (/\baddendum\s+no\.?\s*[a-z0-9]/i.test(text)) return 'writes "Addendum No." instead of "Addendum 1"';
  if (!/^Hi\b[^\n]*!/.test(text.trim())) return 'does not open with her warm greeting';
  if (!text.trim().endsWith(SIGN_OFF)) return 'does not end with her sign-off';
  // EVERY FINDING IS NAMED, under its own heading (or with its form's name, where one bullet covers two forms).
  const sections = text.split(/^\s*\*\*[^*\n]+\*\*\s*$/m).slice(1);
  const bulletsOf = (t) => t.split('\n').filter((l) => /^\s*-\s+/.test(l));
  for (let i = 0; i < topics.length; i++) {
    const t = topics[i];
    const bullets = bulletsOf(sections[i] || '');
    const here = bullets.join('\n');
    const named = codesNamed(here);
    for (const f of t.items) {
      if (f.issue === 'missing_form' || f.issue === 'outdated') {
        const twins = t.items.filter((g) => formParts(g.form).name.toUpperCase() === formParts(f.form).name.toUpperCase()).length > 1;
        if (!formNamed(f.form, bullets, twins)) return `"${f.form}" is not mentioned`;
        continue;
      }
      const n = namesFor(f);
      const elsewhere = bulletsOf(text).filter((b) => new RegExp(`\\b${String(f.form || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(b)).join('\n');
      const ok = [here, elsewhere].some((where) => {
        if (n.section) return new RegExp(`\\b${n.section}\\b`).test(where);
        if (n.codes && n.codes.length) { const c = where === here ? named.codes : codesNamed(where).codes; return n.codes.every((x) => c.has(x)); }
        if (!n.words || !n.words.length) return true;
        return n.words.some((w) => new RegExp(`\\b${stem(w)}`, 'i').test(where));
      });
      if (!ok) return `"${ref(f) || f.form}" is not mentioned`;
    }
    // "14A to 14F" may only cover questions that were found.
    const asked = new Set(t.items.flatMap((f) => [...(namesFor(f).codes || []), ...codesNamed(String(f.item || '')).codes]));
    const extra = [...named.ranged].filter((c) => !asked.has(c));
    if (asked.size && extra.length) return `a range includes ${extra.join(', ')}, which is not in the findings`;
  }
  return wordingProblem(text, topics);
}

/** Wording only: every finding is there and nothing is wrong, it just is not quite her voice. */
function styleProblem(text) {
  const voice = text.match(BANNED_VOICE);
  if (voice) return `uses "${voice[0]}", which is not her voice`;
  if (EMOJI.test(text)) return 'uses an emoji';
  if ((text.match(/!/g) || []).length > 2) return 'more than two exclamation points';
  if ((text.match(/could you update it to yes/gi) || []).length > 1) return 'repeats "Could you update it to Yes?"';
  if ((text.match(/could you check with the seller/gi) || []).length > 1) return 'repeats "Could you check with the seller?"';
  if (/\u2014|\u2013| - /.test(text)) return 'uses a dash inside a sentence';
  const bullets = text.split('\n').filter((l) => /^\s*-\s+/.test(l)).map((l) => l.replace(/\b(?:w|sec|no|approx|vs|etc|st|dr|ave|inc|e\.g|i\.e)\./gi, ''));
  if (bullets.some((l) => (l.match(/[.!?](\s|$)/g) || []).length > 3)) return 'a bullet runs longer than three short sentences';
  return '';
}

/** Style and the matching question's name: worth another try, never worth the backup wording. */
const wordingProblem = (text, topics) => styleProblem(text) || matchingProblem(text, topics);

/** Small things fixed rather than thrown away: a dash inside a sentence, "Addendum No. ONE". */
function tidy(body) {
  return String(body || '').split('\n').map((l) => {
    const m = l.match(/^(\s*-\s+)?(.*)$/);
    return (m[1] || '') + humanAddendum(m[2].replace(/(\d[A-Z]?|\))\s*\u2013\s*(?=[(\dA-Z])/g, '$1 to ').replace(/\s*\u2014\s*|\s+[-\u2013]\s+/g, ', '));
  }).join('\n');
}

function briefOf(topics) {
  return topics.map((t) => ({
    topic: t.name,
    findings: t.items.map((f) => (f.issue === 'missing_form' ? { form: formParts(f.form).name, issue: f.issue, ...(formParts(f.form).note ? { note: formParts(f.form).note } : {}) } : {
      ref: ref(f) || f.form,
      issue: f.issue,
      detail: isBlankSectionIII(f) ? SECTION_III_LINE : humanAddendum(String(f.reason || '').trim()),
      ...(/^(yes|no|checked)$/i.test(String(f.should_be || '').trim()) ? { should_be: String(f.should_be).trim() } : {}),
      ...(f.other_form ? { other_form: f.other_form } : {}),
      ...(matchingQuestion(f) ? { matching_question: matchingQuestion(f) } : {}),
      ...(f.document ? { document: humanAddendum(f.document) } : {}),
      ...(f.fixed_line ? { use_wording: f.fixed_line.replace(/^SPQ Top of page/i, 'TDS and SPQ, top of page 1') } : {}),
    })),
  }));
}

/**
 * The words she never uses, softened in the review's own reasons (the plain
 * body quotes them): "still need to be filled in" -> "still should be filled in".
 */
function softWords(text) {
  return String(text || '')
    .replace(/\b(still )?needs? to be\b/gi, (m, still) => `${still || ''}should be`)
    .replace(/\b(is|are) (still )?needed\b/gi, (m, v, still) => `${v} ${still || ''}outstanding`)
    .replace(/\b(may|might|will|would|could) need\b/gi, '$1 require')
    .replace(/\bneeds? to\b/gi, 'should')
    .replace(/\bneeded\b/gi, 'required')
    .replace(/\bneeds?\b/gi, 'is missing')
    .replace(/\bkindly\b\s*/gi, '')
    .replace(/\bplease have the seller\b/gi, 'could the seller')
    .replace(/\bper the form\b,?\s*/gi, '')
    .replace(/!/g, '.');
}

/** A finding in the backup wording: what is off and the fix, the question said once, no ask on the end. */
function plainLine(f) {
  if (f.fixed_line) return f.fixed_line;
  if (isBlankSectionIII(f)) return SECTION_III_LINE;
  const form = String(f.form || '').trim();
  const item = String(f.item || '').trim();
  const rx = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let said = String(f.reason || '').trim();
  // The item said once (Megan, 2026-10-22: "these all say the section twice"): "SPQ 6G: 6G is marked" -> "SPQ 6G: marked".
  if (item) said = said.replace(new RegExp(`^(?:${rx(form)}\\s+)?${rx(item)}\\b[\\s:,-]*`, 'i'), '');
  if (/^\d+[A-Z]/i.test(item)) said = said.replace(new RegExp(`\\s+(?:on|for)\\s+${rx(item)}(?![\\w(])`, 'i'), '');
  said = said
    // Why the question exists, or the seller quoted back: not for the agent.
    .replace(/\s*\(the item \d+ explanation\b.*\)(?=[.\s]*$)/i, '')
    .replace(/\s*\(whether\b[^()]*(?:\([^()]*\)[^()]*)*\)/gi, '')
    .replace(/\bboth (?:the )?yes and no (?:boxes )?are (?:marked|checked)\b/i, 'Yes and No are both marked')
    .replace(/\bplease mark (?:only )?one(?: answer)?\b/i, 'please pick one')
    .replace(/\s+as Notes? \d+(?: and \d+)? requires?\b/i, '');
  said = humanAddendum(softWords(said)).replace(/\s[-\u2013\u2014]\s|\s*\u2014\s*/g, ', ').replace(/[.;?,\s]+$/, '');
  // "the seller marked SPQ 16A Yes" -> "the seller marked the matching question SPQ 16A Yes" (Megan, 2026-12-16).
  const twin = matchingQuestion(f);
  if (twin) said = said.replace(citedRx(twin.slice(0, 3)), `the matching question ${twin}`).replace(/\bthe (the matching question)/i, '$1');
  // "TDS disclosure date: the disclosure date near the top ..." -> "TDS: the disclosure date near the top ...".
  const again = item && !/^[A-D]?\d|\bII?\b/.test(item) && new RegExp(`^the\\s+['"]?${rx(item)}\\b`, 'i').test(said);
  const r = again ? form : ref(f) || form;
  // "SPQ 7C (ongoing maintenance) is marked Yes..." reads as a sentence; anything else is "SPQ 7C: ...".
  const join = /^(\(|is\b|are\b|was\b|has\b)/i.test(said) ? ' ' : ': ';
  const question = /\b(?:could|would) (?:the seller|you|they)\b[^.]*$/i.test(said);
  // THE FIX, when the finding does not say it. Suggested, never ordered (Megan, 2026-11-03).
  const fixSaid = question || /\b(please|should)\b/i.test(said);
  const should = String(f.should_be || '').trim();
  let fix = '';
  if (!fixSaid && f.issue === 'yes_no_explanation') fix = ' Recommend adding an explanation.';
  else if (!fixSaid && /^checked$/i.test(should)) fix = ' Recommend checking the box.';
  else if (!fixSaid && /^(yes|no)$/i.test(should)) fix = /^II\s*[AB]\b/.test(item) && /^yes$/i.test(should) ? ' Recommend checking the box.' : ` Recommend revising to "${should.charAt(0).toUpperCase()}${should.slice(1).toLowerCase()}".`;
  return `${r}${join}${said}${question ? '?' : '.'}${fix}`;
}

/**
 * The backup wording, for when the written body failed its check. "Could you
 * check with the seller?" is said ONCE, in the opening line, never on every
 * bullet (Megan, 2026-12-11).
 */
function plainBody(firstName, topics) {
  const asks = topics.some((t) => t.items.some((f) => f.issue !== 'missing_form' && f.issue !== 'outdated'));
  const missing = topics.some((t) => t.name === MISSING);
  const opener = !asks ? openerFor(firstName)
    : openerFor(firstName).replace(LEAD_IN, missing ? 'Just a few things left, could you check on these with the seller?' : 'Could you check on a few things with the seller?');
  const lines = [opener, ''];
  for (const t of topics) {
    lines.push(`**${t.name}**`);
    for (const f of t.items) {
      if (f.issue !== 'missing_form') { lines.push(`- ${plainLine(f)}`); continue; }
      // The list line as written; its dash becomes a comma, or parentheses round a spelled-out name ("MCA (Market Conditions Advisory)").
      const { name, note } = formParts(f.form);
      const spelledOut = /\s[-\u2013\u2014]\s/.test(f.form) && /^(?:[A-Z][a-z]+|and|of|to|the)(?:\s+(?:[A-Z][a-z]+|and|of|to|the|for))+$/.test(note);
      lines.push(spelledOut ? `- ${name} (${note})` : `- ${String(f.form).replace(/\s+[-–—]\s+/g, ', ').replace(/, (If|Yes)\b/g, (m) => m.toLowerCase())}`);
    }
    lines.push('');
  }
  lines.push(SIGN_OFF);
  return lines.join('\n');
}

const ATTEMPTS = 3;
/**
 * The email body, written and checked. `call` is callClaude (a stub in checks).
 * Returns { body, written, rejected }: written=false means the backup wording
 * was used; `rejected` has the exact reason each attempt was turned down, kept
 * in the saved record and shown in the red box. When the only thing left wrong
 * after the last try is style (one word, one "!"), the written body still goes
 * out: it names every finding and reads far better than the backup.
 */
async function writeBody({ topics, firstName = '', call, model, note = '' }) {
  if (!topics.length) return { body: '', written: true, rejected: [] };
  const rejected = [];
  let feedback = '';
  let usable = '';
  for (let attempt = 0; attempt < ATTEMPTS && call; attempt++) {
    try {
      const raw = await call({
        fn: 'email-triage',
        model,
        effort: 'medium',
        maxTokens: 4000,
        note,
        content: [{ type: 'text', text: `${STYLE}\n\nFIRST NAME: ${firstName || '(none: write "Hi there!")'}\n\nTOPICS AND FINDINGS\n${JSON.stringify(briefOf(topics), null, 1)}${feedback}` }],
      });
      const body = tidy(String(typeof raw === 'string' ? raw : (raw && (raw.text || (raw.content && raw.content[0] && raw.content[0].text))) || '').trim()
        .replace(/^```\w*\n?|\n?```$/g, '').trim());
      const why = checkBody(body, topics);
      if (!why) return { body, written: true, rejected };
      rejected.push(why);
      if (why === wordingProblem(body, topics)) usable = body;
      console.warn(`[email-triage] ${note}: attempt ${attempt + 1} not used (${why})`);
      feedback = `\n\nYOUR LAST ANSWER:\n${body}\n\nIT WAS NOT USABLE: ${why}. Fix that and keep everything else.`;
    } catch (err) {
      rejected.push(`the writer call failed: ${err.message}`);
      console.warn(`[email-triage] ${note}: attempt ${attempt + 1} failed: ${err.message}`);
    }
  }
  if (usable) return { body: usable, written: true, rejected };
  if (call) console.error(`[email-triage] BACKUP WORDING USED for ${note}: ${rejected.map((r, i) => `try ${i + 1}: ${r}`).join(' | ')}`);
  return { body: plainBody(firstName, topics), written: false, rejected };
}

/** The summary she reads above the draft (and deletes before sending). */
function summaryOf({ topics, held, glance, trimmed, written, rejected = [], bullets, auto = [], attachments = 0, setAside = [] }) {
  // The checklist items as they read in the email (two forms fixed by one bullet count once).
  const items = Number.isFinite(bullets) ? bullets : topics.reduce((n, t) => n + t.items.length, 0);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const head = `${topics.length} topic${topics.length === 1 ? '' : 's'} and ${items} checklist item${items === 1 ? '' : 's'} in this email, ${held.length + glance.length} item${held.length + glance.length === 1 ? '' : 's'} held back.`;
  const flags = [
    setAside.length ? 'SOME FORMS CAME IN BUT WERE SET ASIDE as a previous sale, and NOT counted as received. See the list below.' : '',
    // Shown on every draft (Megan, 2026-12-02): what the approved rules settled without a person.
    `${plural(auto.length, 'item', 'items')} auto-resolved (details in the saved record).`,
    attachments ? `${plural(attachments, 'attachment', 'attachments')} referred to in the forms ${attachments === 1 ? 'is' : 'are'} not in the package.` : '',
    trimmed ? `TRIMMED TO ${MAX_TOPICS} TOPICS: the rest are in the held-back list.` : '',
    written ? '' : `THE WORDING COULD NOT BE WRITTEN: the bullets below are plain; edit them before sending.${rejected.length ? ` (Why: ${rejected[rejected.length - 1]}.)` : ''}`,
  ].filter(Boolean);
  return { head, flags, glance, held, setAside };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The red box above the draft, text and HTML. */
function summaryBox(s) {
  const section = (title, list) => (list.length ? [`${title}:`, ...list.map((h) => `- ${h.item}: ${h.why}`)] : []);
  const textLines = [s.head, ...s.flags, ...section('Set aside, not counted', s.setAside || []), ...section('Needs a human glance', s.glance), ...section('Held back', s.held)];
  const text = `*** SUMMARY (delete this section before you send) ***\n${textLines.join('\n')}\n---------- delete through here ----------\n\n`;
  const list = (title, l) => (l.length
    ? `<p style="margin:8px 0 4px 0;color:#c62828"><strong>${esc(title)}</strong></p><ul style="margin:0 0 6px 0;padding-left:22px;color:#c62828">${l.map((h) => `<li style="margin:0 0 4px 0">${esc(h.item)}: ${esc(h.why)}</li>`).join('')}</ul>`
    : '');
  const html = '<p style="margin:0 0 6px 0;color:#c62828"><strong>SUMMARY (delete from here to the line below before you send)</strong></p>'
    + `<p style="margin:0 0 6px 0;color:#c62828">${esc(s.head)}</p>`
    + s.flags.map((f) => `<p style="margin:0 0 6px 0;color:#c62828"><strong>${esc(f)}</strong></p>`).join('')
    + list('Set aside, not counted', s.setAside || []) + list('Needs a human glance', s.glance) + list('Held back', s.held)
    + '<p style="margin:0 0 16px 0;color:#c62828">---------- delete through here ----------</p>\n';
  return { text, html };
}

/** The email body as HTML: bold headings, bulleted checklists, plain paragraphs. */
function bodyHtml(body) {
  const out = [];
  let inList = false;
  const close = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (const raw of String(body || '').split('\n')) {
    const line = raw.trim();
    if (!line) { close(); continue; }
    const h = /^\*\*([^*]+)\*\*$/.exec(line);
    if (h) { close(); out.push(`<p style="margin:14px 0 4px 0"><strong>${esc(h[1])}</strong></p>`); continue; }
    if (/^-\s+/.test(line)) {
      if (!inList) { out.push('<ul style="margin:0 0 8px 0;padding-left:22px">'); inList = true; }
      out.push(`<li style="margin:0 0 4px 0">${esc(line.replace(/^-\s+/, '')).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')}</li>`);
      continue;
    }
    close();
    out.push(`<p style="margin:0 0 8px 0">${esc(line)}</p>`);
  }
  close();
  return out.join('\n');
}

/** Everything the email step needs: the summary box and the body, text and HTML, and the held lists for the deal. */
async function composeEmail({ flags, verify, stillNeeded, outdated, autoNotes = [], setAside = [], firstName, call, model, note }) {
  const t = triage({ flags, verify, stillNeeded, outdated, autoNotes });
  const { body, written, rejected } = await writeBody({ topics: t.topics, firstName, call, model, note });
  const bullets = String(body || '').split('\n').filter((l) => /^\s*-\s+/.test(l)).length;
  const s = summaryOf({ ...t, written, rejected, bullets, setAside });
  const box = summaryBox(s);
  return {
    ...t,
    written,
    rejected,
    summary: s,
    boxText: box.text,
    boxHtml: box.html,
    bodyText: body,
    bodyHtml: bodyHtml(body),
    heldLines: t.held.map((h) => `${h.item}: ${h.why}`),
    glanceLines: t.glance.map((h) => `${h.item}: ${h.why}`),
    autoLines: t.auto.map((h) => `${h.item}: ${h.why}`),
  };
}

module.exports = { restsOnReportOnly, MATERIAL, humanAddendum, triage, bucketOf, topicOf, checkBody, formParts, codesNamed, matchingQuestion, tidy, writeBody, summaryOf, summaryBox, bodyHtml, composeEmail, plainBody, softWords, openerFor, MAX_TOPICS, SIGN_OFF, LEAD_IN, MISSING };
