// netlify/functions/lib/email-triage.js
//
// WHAT GOES IN THE EMAIL TO THE LISTING SIDE, AND HOW IT READS (Megan,
// 2026-12-02, after 231 S Orchard Dr's 16-bullet email: "this response in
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
const SIGN_OFF = "Let me know if any of these don't apply. Thanks!";
const LEAD_IN = 'I went through everything and have a few things for the seller:';

const MATERIAL = /\b(permit\w*|unpermitted|lien\w*|payments?|owe[ds]?|owing|ppa|power purchase|leased?|financ\w*|defects?|broken|leak\w*|damage\w*|not (?:in )?(?:operating|working)|mold|crack\w*|foundation|roof)\b/i;
const MLS = /\bmls\b/i;
const POINTED_ELSEWHERE = /\b(see (?:paragraph|section|the ppa|attached|addendum)|refer(?:s|red)? to|per the (?:ppa|lease|agreement)|obligations under)\b/i;
const GLANCE = /\b(check|confirm|verify|look at|spot-?check|before requesting|make sure)\b/i;

const txt = (f) => `${(f && f.form) || ''} ${(f && f.item) || ''} ${(f && f.reason) || ''} ${(f && f.other_form) || ''} ${(f && f.document) || ''}`;
const ref = (f) => [f && f.form, f && f.item].filter(Boolean).join(' ').trim();

/** One finding: 'must' or 'hold', with the reason a held one is held. */
function bucketOf(f) {
  if (!f) return ['hold', ''];
  if (f.fixed_line) return ['must', ''];
  if (MLS.test(txt(f)) && !/\b(SPQ|TDS)\b/.test(String(f.other_form || ''))) return ['hold', 'an MLS mismatch'];
  if (f.issue === 'yes_no_explanation' && POINTED_ELSEWHERE.test(String(f.reason || '')) && Number(f.pass_count || 0) < Number(f.pass_total || 0))
    return ['hold', 'the seller answered it by pointing to another document'];
  if ((f.issue === 'explanation_unclear' || f.issue === 'detail_incomplete') && !MATERIAL.test(txt(f))) return ['hold', 'minor wording in an explanation, no buyer impact'];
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
  if (name === 'Still need') return 0;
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
function triage({ flags = [], verify = [], stillNeeded = [], outdated = [] } = {}) {
  const held = [];
  const glance = [];
  const must = [];
  const seen = new Set();
  for (const f of flags) {
    if (!f) continue;
    // Her never-chase rule (2026-11-24): nothing is asked off the earthquake statement, its own answers or another form read against it.
    if (/earthquake risk disclosure|earthquake (?:hazards? )?(?:statement|disclosure)/i.test(`${f.form || ''} ${f.other_form || ''} ${f.document || ''}`)) continue;
    const key = `${ref(f)}|${f.issue}|${f.fixed_line || ''}`.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const [b, why] = bucketOf(f);
    if (b === 'must') must.push(f);
    else held.push({ item: ref(f) || 'Item', why });
  }
  // What the audit already routed to the check list: a glance when it asks a person to check, else held.
  const sheets = new Map();
  for (const v of verify) {
    if (!v) continue;
    if (v.kind === 'addendum') {
      const sheet = String(v.sheet || "the seller's explanations sheet").replace(/\s*\([^()]*\)\s*\)?$/, '').trim();
      sheets.set(sheet, [...(sheets.get(sheet) || []), [v.form, v.sub].filter(Boolean).join(' ')]);
      continue;
    }
    const note = String(v.short || v.note || '').trim();
    const first = note.split(/(?<=[.!?])\s+(?=[A-Z])/)[0] || note;
    const line = { item: String(v.item || 'Item').trim(), why: first.length > 200 ? `${first.slice(0, 197).trim()}...` : first };
    if (GLANCE.test(note)) glance.push(line);
    else held.push(line);
  }
  for (const [sheet, refs] of sheets) held.push({ item: [...new Set(refs)].join(', '), why: `answered on ${sheet} (spot-check only)` });

  const groups = new Map();
  if (stillNeeded.length) groups.set('Still need', stillNeeded.map((name) => ({ form: name, item: '', issue: 'missing_form', reason: `${name} is still needed` })));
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
  return { topics, held, glance, trimmed };
}

const STYLE = `You write the body of an email from Megan, a friendly, busy California transaction coordinator, to
the listing agent about their seller's disclosures. It must read like she typed it herself, and it is also a
checklist the person making the corrections can tick off.

FORMAT, exactly (Markdown):
Hi {first name},

Thanks so much for sending these over! ${LEAD_IN}

**<Topic heading>**
- <one sentence>
- <one sentence>

**<next topic>**
- ...

${SIGN_OFF}

RULES
- One bold heading per topic given, in the order given, and no others. The heading is 1 to 3 plain words; you may
  name it more specifically than the topic label (e.g. "Backyard pump" for "Repairs").
- Under each heading, one bullet per specific fix. Each bullet is ONE sentence saying what is wrong and what to
  change, naming the form and question numbers (e.g. SPQ 8E, SOLAR 3B(2)) so it is easy to find.
- Two findings that are the same fix on two forms (two forms that must match) are ONE bullet naming both.
- Use every finding given; never add one. A "Still need" topic lists each form still needed as a bullet.
- Vary the wording. Never write "Could you update it to Yes?" more than once in the whole email.
- No dashes inside sentences. No filler ("just", "I noticed", "we received").
- Never mention AI, automation, an audit, a review, a system or a checklist.
- A finding with "use_wording" is written with that meaning, in one sentence.`;

const BANNED = /\b(AI|A\.I\.|automat\w*|audit\w*|reviewed|review process|system[- ]generated|checklist)\b/;

/** Why a written body is not usable, or '' when it is. */
function checkBody(body, topics) {
  const text = String(body || '');
  if (!text.trim()) return 'empty';
  const headings = (text.match(/^\s*\*\*[^*\n]+\*\*\s*$/gm) || []).length;
  if (headings !== topics.length) return `${headings} bold headings for ${topics.length} topics`;
  if (BANNED.test(text.replace(/\bSOLAR\b/g, ''))) return 'mentions AI, an audit, a review or a checklist';
  if (!text.trim().endsWith(SIGN_OFF)) return 'does not end with her sign-off';
  if ((text.match(/could you update it to yes/gi) || []).length > 1) return 'repeats "Could you update it to Yes?"';
  if (/—|–| - /.test(text)) return 'uses a dash inside a sentence';
  for (const t of topics) {
    for (const f of t.items) {
      // A fixed-wording ask (the ADU header box) is named by what it is about, not by its item label.
      const r = f.fixed_line ? (/dwelling unit/i.test(f.fixed_line) ? 'dwelling unit' : '') : (f.issue === 'missing_form' || f.issue === 'outdated') ? String(f.form) : String(f.item || '');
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
      detail: String(f.reason || '').trim(),
      ...(f.other_form ? { other_form: f.other_form } : {}),
      ...(f.document ? { document: f.document } : {}),
      ...(f.fixed_line ? { use_wording: f.fixed_line.replace(/^SPQ Top of page/i, 'TDS and SPQ, top of page 1') } : {}),
    })),
  }));
}

/** Grouped plain bullets, for when the written body failed its check: never the old one-line-per-finding list. */
function plainBody(firstName, topics) {
  const lines = [`Hi${firstName ? ` ${firstName}` : ''},`, '', `Thanks so much for sending these over! ${LEAD_IN}`, ''];
  for (const t of topics) {
    lines.push(`**${t.name}**`);
    for (const f of t.items) {
      const r = ref(f) || f.form;
      lines.push(`- ${f.fixed_line ? f.fixed_line : `${r}: ${String(f.reason || '').trim().replace(/\.$/, '')}.`}`);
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
function summaryOf({ topics, held, glance, trimmed, written, bullets }) {
  // The checklist items as they read in the email (two forms fixed by one bullet count once).
  const items = Number.isFinite(bullets) ? bullets : topics.reduce((n, t) => n + t.items.length, 0);
  const head = `${topics.length} topic${topics.length === 1 ? '' : 's'} and ${items} checklist item${items === 1 ? '' : 's'} in this email, ${held.length + glance.length} item${held.length + glance.length === 1 ? '' : 's'} held back.`;
  const flags = [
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
async function composeEmail({ flags, verify, stillNeeded, outdated, firstName, call, model, note }) {
  const t = triage({ flags, verify, stillNeeded, outdated });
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
  };
}

module.exports = { triage, bucketOf, topicOf, checkBody, writeBody, summaryOf, summaryBox, bodyHtml, composeEmail, plainBody, MAX_TOPICS, SIGN_OFF };
