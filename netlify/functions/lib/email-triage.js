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
//   2. GROUP the must-asks under a short bold topic; one bullet per fix, two
//      forms that must match as ONE bullet.
//   3. At most 5 TOPICS, ranked; the rest held back, and the summary says so.
//   4. WRITTEN in her voice (greeting, one-line thanks, lead-in, the topics,
//      "Let me know if any of these don't apply. Thanks!"), never mentioning
//      AI, automation, an audit or a review. Checked after writing; a result
//      that fails is never used, and the draft says its wording needs editing.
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

/** One finding: 'must' or 'hold', with the reason a held one is held. */
function bucketOf(f) {
  if (!f) return ['hold', ''];
  if (f.fixed_line) return ['must', ''];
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
    // A checked box with its own detail left blank is asked (Megan, 15408 Sutton / a past deal, 2026-11-24: "220V with no location"; tests/deals).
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
  // A seller form left unsigned is always asked, whatever the review called it (2506 Westminster: "the TDS and its addendum are not signed" was held as minor; tests/deals).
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

/** The group a must-ask belongs to (the writer may name the heading more specifically, e.g. "Backyard pump"). */
function topicOf(f) {
  if (f.fixed_line && /dwelling unit/i.test(f.fixed_line)) return 'ADU';
  const t = txt(f);
  if (/additional (?:dwelling )?units?\b|\badu\b/i.test(String(f.item || ''))) return 'ADU';
  if (/^solar\b/i.test(String(f.form || '')) || /\b(solar|ppa|power purchase|powerwall|net (?:energy )?metering)\b/i.test(t)) return 'Solar';
  if (/\b(permit\w*|unpermitted|remodel\w*|addition|improvement\w*|change order|construction)\b/i.test(t)) return 'Permits and improvements';
  if (/\b(broken|leak\w*|damage\w*|not (?:in )?(?:operating|working)|pump|defect\w*|crack\w*|mold|roof|foundation)\b/i.test(t)) return 'Repairs';
  return String(f.form || 'Other').toUpperCase();
}

/** Where a topic ranks (lower first): missing forms, legally material, a contradiction, a blank, the rest. */
function rankOf(name, items) {
  if (name === MISSING) return 0;
  if (name === 'Current versions') return 1;
  if (items.some((f) => MATERIAL.test(txt(f)))) return 2;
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
    // A fixed line is ONE ask whichever form raised it (the ADU header box on the TDS and the SPQ printed twice, 231 S Orchard; tests/deals).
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
  return { topics, held, glance, trimmed, auto, attachments };
}

const STYLE = `You write the body of an email from Megan, a California transaction coordinator, to the listing
agent about their seller's disclosures. Her voice: warm, friendly and professional, a TC who is good at her job
and nice to work with. Upbeat, kind and polished ("girly professional"), never stiff, robotic or like a form. It
is also a checklist the person making the corrections can tick off.

FORMAT, exactly (Markdown):
Hi {first name}! Thank you so much for sending these over. ${LEAD_IN}

**<Topic heading>**
- <one short ask>
- <one short ask>

**<next topic>**
- ...

${SIGN_OFF}

EXAMPLE OF THE VOICE (match this tone; the content always comes from the findings given):
Hi Jeremy! Thank you so much for sending these over. ${LEAD_IN}

**${MISSING}**
- NHD Statement
- LA AVID
- Earthquake Booklet receipt

**SPQ**
- 7C: marked Yes for ongoing maintenance, but the addendum doesn't say what the service is. Could the seller let us know what it covers?
- 7D: painting in the last 12 months is marked Yes with no details. Would you mind asking the seller what was painted and when?

${SIGN_OFF}

RULES
- One bold heading per topic given, in the order given, and no others. The heading is 1 to 3 plain words; you may
  name it more specifically than the topic label (e.g. "Backyard pump" for "Repairs"). Forms still missing go under
  "${MISSING}", one form name per bullet.
- One plain ask per bullet, short: what is off, then a friendly ask. Name the question number (7C, 8E, SOLAR 3B(2))
  so it is easy to find; under a form heading like "SPQ" the number alone is fine.
- Sound like a real person asking for help: "Could you ask the seller to...", "Would you mind...", "Could the
  seller let us know...". Vary the phrasing from bullet to bullet.
- Two findings that are the same fix on two forms (two forms that must match) are ONE bullet naming both.
- Use every finding given; never add one.
- At most TWO exclamation points in the whole email: the one in the opener and the one in the closing line. None
  in the bullets. No emojis.
- Never write: "need" (any form: needs, needed), "kindly", "per the form", "please have the seller", legal
  wording, "Could you update it to Yes?" more than once.
- Name an addendum the way a person would: "Addendum 1" or "the addendum", never "Addendum No. ONE".
- No dashes inside sentences.
- Never mention AI, automation, an audit, a review, a system or a checklist.
- A finding with "use_wording" is written with that meaning, in one short bullet.`;

const BANNED = /\b(AI|A\.I\.|automat\w*|audit\w*|reviewed|review process|system[- ]generated|checklist)\b/;
/** Her voice, never (2026-12-02): stiff or form-like wording, and "need" (2026-11-20). */
const BANNED_VOICE = /\b(kindly|per the form|please have the seller|need|needs|needed|needing|pursuant|herein|aforementioned)\b/i;
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

/** Why a written body is not usable, or '' when it is. */
function checkBody(body, topics) {
  const text = String(body || '');
  if (!text.trim()) return 'empty';
  const headings = (text.match(/^\s*\*\*[^*\n]+\*\*\s*$/gm) || []).length;
  if (headings !== topics.length) return `${headings} bold headings for ${topics.length} topics`;
  if (BANNED.test(text.replace(/\bSOLAR\b/g, ''))) return 'mentions AI, an audit, a review or a checklist';
  const voice = text.match(BANNED_VOICE);
  if (voice) return `uses "${voice[0]}", which is not her voice`;
  if (EMOJI.test(text)) return 'uses an emoji';
  if (/\baddendum\s+no\.?\s*[a-z0-9]/i.test(text)) return 'writes "Addendum No." instead of "Addendum 1"';
  if ((text.match(/!/g) || []).length > 2) return 'more than two exclamation points';
  if (!/^Hi\b[^\n]*!/.test(text.trim())) return 'does not open with her warm greeting';
  if (!text.trim().endsWith(SIGN_OFF)) return 'does not end with her sign-off';
  if ((text.match(/could you update it to yes/gi) || []).length > 1) return 'repeats "Could you update it to Yes?"';
  if (/—|–| - /.test(text)) return 'uses a dash inside a sentence';
  for (const t of topics) {
    for (const f of t.items) {
      // A fixed-wording ask (the ADU header box) is named by what it is about, not by its item label.
      /*
      THE ITEM'S CODE, NOT ITS WHOLE LABEL (100 Example Ave, 2026-12-02: the
        writer failed twice and the plain wording went out, because "TDS II A
        220 Volt Wiring" and "seller signature" were looked for word for word).
        "II A", "6D", "13B(2)", "Section I", "APN"; a signature item by "sign".
      */
      const item = String(f.item || '').trim();
      const code = (item.match(/^(section\s+[ivx]+\b|[ivx]+\s*[a-z]\b|\d+[a-z]?(?:\(\d+\))?|[a-z]\d+)/i) || [])[0] || item.split(/\s+/)[0] || '';
      const r = f.fixed_line ? (/dwelling unit/i.test(f.fixed_line) ? 'dwelling unit' : '') : (f.issue === 'missing_form' || f.issue === 'outdated') ? String(f.form) : /signature/i.test(item) ? 'sign' : code;
      const needle = r.replace(/\s+/g, '').toUpperCase();
      if (needle && !text.replace(/\s+/g, '').toUpperCase().includes(needle)) return `"${ref(f) || f.form}" is not mentioned`;
    }
  }
  const bullets = text.split('\n').filter((l) => /^\s*-\s+/.test(l));
  if (bullets.some((l) => (l.match(/[.!?](\s|$)/g) || []).length > 2)) return 'a bullet runs longer than one sentence';
  return '';
}

function briefOf(topics) {
  return topics.map((t) => ({
    topic: t.name,
    findings: t.items.map((f) => ({
      ref: ref(f) || f.form,
      issue: f.issue,
      detail: humanAddendum(String(f.reason || '').trim()),
      ...(f.other_form ? { other_form: f.other_form } : {}),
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
    .replace(/\bneeds? to\b/gi, 'should')
    .replace(/\bneeded\b/gi, 'required')
    .replace(/\bneeds?\b/gi, 'is missing')
    .replace(/\bkindly\b\s*/gi, '')
    .replace(/\bplease have the seller\b/gi, 'could the seller')
    .replace(/\bper the form\b,?\s*/gi, '')
    .replace(/!/g, '.');
}

/** Grouped plain bullets in her voice, for when the written body failed its check: never the old one-line-per-finding list. */
function plainBody(firstName, topics) {
  const lines = [openerFor(firstName), ''];
  for (const t of topics) {
    lines.push(`**${t.name}**`);
    for (const f of t.items) {
      if (f.issue === 'missing_form') { lines.push(`- ${f.form}`); continue; }
      const r = ref(f) || f.form;
      // The item said once (Megan, 2026-10-22: "these all say the section twice"): "SPQ 6G: 6G is marked" -> "SPQ 6G: marked".
      const item = String(f.item || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const said = item ? String(f.reason || '').trim().replace(new RegExp(`^(?:${String(f.form || '').trim()}\\s+)?${item}\\b[\\s:,-]*`, 'i'), '') : String(f.reason || '').trim();
      // "SPQ 7C (ongoing maintenance) is marked Yes..." reads as a sentence; anything else is "SPQ 7C: ...".
      const join = /^(\(|is\b|are\b|was\b|has\b)/i.test(said) ? ' ' : ': ';
      // Already an ask: "could/would ..." ends with "?", "please ..." with "."; otherwise her friendly ask is added.
      const question = /\b(could|would)\b[^.]*$/i.test(said);
      const request = !question && /\bplease\b[^.]*$/i.test(said);
      const end = question ? '?' : request ? '.' : '. Could you check with the seller?';
      lines.push(`- ${f.fixed_line ? f.fixed_line : `${r}${join}${humanAddendum(softWords(said)).replace(/[.;?]\s*$/, '')}${end}`}`);
    }
    lines.push('');
  }
  lines.push(SIGN_OFF);
  return lines.join('\n');
}

/**
 * The email body, written and checked. `call` is callClaude (a stub in checks).
 * Returns { body, written } where written=false means the plain grouped body
 * was used and the summary says the wording needs editing.
 */
async function writeBody({ topics, firstName = '', call, model, note = '' }) {
  if (!topics.length) return { body: '', written: true };
  let feedback = '';
  for (let attempt = 0; attempt < 2 && call; attempt++) {
    try {
      const raw = await call({
        fn: 'email-triage',
        model,
        effort: 'medium',
        maxTokens: 4000,
        note,
        content: [{ type: 'text', text: `${STYLE}\n\nFIRST NAME: ${firstName || '(none: write "Hi,")'}\n\nTOPICS AND FINDINGS\n${JSON.stringify(briefOf(topics), null, 1)}${feedback}` }],
      });
      const body = String(typeof raw === 'string' ? raw : (raw && (raw.text || (raw.content && raw.content[0] && raw.content[0].text))) || '').trim()
        .replace(/^```\w*\n?|\n?```$/g, '').trim();
      const why = checkBody(body, topics);
      if (!why) return { body, written: true };
      console.warn(`[email-triage] ${note}: attempt ${attempt + 1} not used (${why})`);
      feedback = `\n\nYOUR LAST ANSWER WAS NOT USABLE: ${why}. Fix that and keep everything else.`;
    } catch (err) {
      console.warn(`[email-triage] ${note}: attempt ${attempt + 1} failed: ${err.message}`);
    }
  }
  return { body: plainBody(firstName, topics), written: false };
}

/** The summary she reads above the draft (and deletes before sending). */
function summaryOf({ topics, held, glance, trimmed, written, bullets, auto = [], attachments = 0 }) {
  // The checklist items as they read in the email (two forms fixed by one bullet count once).
  const items = Number.isFinite(bullets) ? bullets : topics.reduce((n, t) => n + t.items.length, 0);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const head = `${topics.length} topic${topics.length === 1 ? '' : 's'} and ${items} checklist item${items === 1 ? '' : 's'} in this email, ${held.length + glance.length} item${held.length + glance.length === 1 ? '' : 's'} held back.`;
  const flags = [
    // Shown on every draft (Megan, 2026-12-02): what the approved rules settled without a person.
    `${plural(auto.length, 'item', 'items')} auto-resolved (details in the saved record).`,
    attachments ? `${plural(attachments, 'attachment', 'attachments')} referred to in the forms ${attachments === 1 ? 'is' : 'are'} not in the package.` : '',
    trimmed ? `TRIMMED TO ${MAX_TOPICS} TOPICS: the rest are in the held-back list.` : '',
    written ? '' : 'THE WORDING COULD NOT BE WRITTEN: the bullets below are plain; edit them before sending.',
  ].filter(Boolean);
  return { head, flags, glance, held };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The red box above the draft, text and HTML. */
function summaryBox(s) {
  const section = (title, list) => (list.length ? [`${title}:`, ...list.map((h) => `- ${h.item}: ${h.why}`)] : []);
  const textLines = [s.head, ...s.flags, ...section('Needs a human glance', s.glance), ...section('Held back', s.held)];
  const text = `*** SUMMARY (delete this section before you send) ***\n${textLines.join('\n')}\n---------- delete through here ----------\n\n`;
  const list = (title, l) => (l.length
    ? `<p style="margin:8px 0 4px 0;color:#c62828"><strong>${esc(title)}</strong></p><ul style="margin:0 0 6px 0;padding-left:22px;color:#c62828">${l.map((h) => `<li style="margin:0 0 4px 0">${esc(h.item)}: ${esc(h.why)}</li>`).join('')}</ul>`
    : '');
  const html = '<p style="margin:0 0 6px 0;color:#c62828"><strong>SUMMARY (delete from here to the line below before you send)</strong></p>'
    + `<p style="margin:0 0 6px 0;color:#c62828">${esc(s.head)}</p>`
    + s.flags.map((f) => `<p style="margin:0 0 6px 0;color:#c62828"><strong>${esc(f)}</strong></p>`).join('')
    + list('Needs a human glance', s.glance) + list('Held back', s.held)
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
async function composeEmail({ flags, verify, stillNeeded, outdated, autoNotes = [], firstName, call, model, note }) {
  const t = triage({ flags, verify, stillNeeded, outdated, autoNotes });
  const { body, written } = await writeBody({ topics: t.topics, firstName, call, model, note });
  const bullets = String(body || '').split('\n').filter((l) => /^\s*-\s+/.test(l)).length;
  const s = summaryOf({ ...t, written, bullets });
  const box = summaryBox(s);
  return {
    ...t,
    written,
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

module.exports = { restsOnReportOnly, MATERIAL, humanAddendum, triage, bucketOf, topicOf, checkBody, writeBody, summaryOf, summaryBox, bodyHtml, composeEmail, plainBody, softWords, openerFor, MAX_TOPICS, SIGN_OFF, LEAD_IN, MISSING };
