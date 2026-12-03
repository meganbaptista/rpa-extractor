// netlify/functions/lib/draft-record.js
//
// LEARNING FROM WHAT WAS SENT (Megan, 2026-12-02: "Make the disclosure audit
// learn from corrections instead of relying on Megan to relay them").
//
// Part 1, the record: what Keeva drafted, saved when the draft is made, keyed by
// the job (and the Gmail thread / draft): the body, every bullet with its item
// code, topic and bucket (must ask / glance / held back), the auto-resolved
// list, and whether the writer or the backup wording was used.
//
// Part 2, the comparison: the reply actually sent in that thread, read the same
// way, compared per item code: DELETED, ADDED (or "unmatched" when it names no
// code), REWORDED, UNCHANGED. Every difference becomes a "learned correction",
// status "pending". Nothing is applied: a rule only exists after Megan approves.
//
// Pure (no I/O): the scheduled function and the tests feed it text.

const FORMS = ['TDS', 'SPQ', 'FHDS', 'SOLAR', 'AVID', 'ESD', 'LPD', 'WCMD', 'WHSD', 'SFLS', 'NHD', 'DIA', 'SBSA', 'MCA', 'TOA', 'ADM', 'AEA', 'RCSD-S', 'BIA'];
const FORM_RX = new RegExp(`\\b(${FORMS.join('|').replace(/-/g, '\\-')})\\b`, 'i');

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const lc = (s) => norm(s).toLowerCase();

/** The email body only: the red summary box and the quoted history are cut. */
function bodyOnly(text) {
  let t = String(text || '');
  const cut = t.lastIndexOf('delete through here');
  if (cut >= 0) t = t.slice(t.indexOf('\n', cut) + 1);
  const quote = t.search(/^\s*On .+wrote:\s*$|^\s*-{2,}\s*Original Message|^\s*>+/m);
  if (quote > 0) t = t.slice(0, quote);
  return t;
}

/**
 * The item codes a line names: "SPQ 7C", "TDS II A", "TDS Section I",
 * "FHDS 2C(4)", "2C (4) - (6)" (a range: 2C(4), 2C(5), 2C(6)), "TDS C7", "APN",
 * "seller signature". A code with no form takes the heading's form ("SPQ:").
 */
function codesIn(line, headingForm = '', whole = false) {
  const text = norm(line).replace(/^[-*•●]\s*/, '');
  const form = ((text.match(FORM_RX) || [])[1] || headingForm || '').toUpperCase();
  const out = new Set();
  const add = (item) => out.add(`${form ? `${form} ` : ''}${item}`.toUpperCase().replace(/\s+/g, ' ').trim());
  // "2C (4) - (6), (11), (12)": every sub-item in the run.
  const run = text.match(/\b(\d{1,2}[A-Z])\s*\((\d+)\)((?:\s*(?:-|,|and|to)\s*\(\d+\))*)/i);
  if (run) {
    const nums = [Number(run[2])];
    const tail = run[3] || '';
    const parts = tail.match(/(-|,|and|to)\s*\((\d+)\)/gi) || [];
    for (const p of parts) {
      const n = Number(p.match(/\((\d+)\)/)[1]);
      if (/^-|^to/i.test(p.trim())) { for (let k = nums[nums.length - 1] + 1; k <= n; k++) nums.push(k); } else nums.push(n);
    }
    for (const n of nums) add(`${run[1].toUpperCase()}(${n})`);
  }
  // The codes a bullet is ABOUT sit before its first colon; a glance or held line is read whole (its label is "FHDS Section 3").
  const lead = whole ? text : text.split(/[:;]|\s[-–]\s/)[0];
  for (const m of lead.matchAll(/\bSection\s+([IVX]+|\d)\b/gi)) add(`SECTION ${m[1].toUpperCase()}`);
  for (const m of lead.matchAll(/\b(II|III|IV)\s+([A-D])\b/g)) add(`${m[1]} ${m[2]}`);
  for (const m of lead.matchAll(/\b(\d{1,2}[A-Z](?:\(\d+\))?)(?![A-Za-z])/g)) if (!run || !m[1].startsWith(run[1])) add(m[1].replace(/\s+/g, ''));
  for (const m of lead.matchAll(/\b([A-C]\d{1,2})\b/g)) add(m[1]);
  if (/\bAPN\b|parcel number/i.test(lead)) add('APN');
  // A signature item names a signature line ("seller signature", "not signed", "sign and date"), not "the signed receipt" (9828 Easton).
  if (/\bsignature\b|\bnot\s+(?:been\s+)?signed\b|\bsign and date\b/i.test(lead) && !out.size) add('SELLER SIGNATURE');
  return [...out];
}

/*
  THE FORM A "STILL OUTSTANDING" BULLET ASKS FOR, as a sentence or a name
  (9828 Easton: "Please send over the NHD Statement when you have it." and
  "NHD Statement" are the same ask): the words of the form, filler dropped.
*/
function formName(text) {
  return norm(text)
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/^(?:please\s+)?(?:send(?:\s+over)?|we\s+(?:also\s+)?(?:still\s+)?(?:need|are\s+missing)|please\s+include|could\s+you\s+send)\s+(?:the\s+)?/i, '')
    .replace(/^the\s+/i, '')
    .replace(/\s+(?:is|are)\s+still\s+(?:outstanding|missing|needed)\b.*$/i, '')
    .replace(/\s+(?:when you have it|as well|too)\b.*$/i, '')
    .replace(/[.!?]+$/, '')
    .toUpperCase()
    .trim();
}

// "**Still need**" (markdown), "*Still need*" / "_Still need_" (Gmail's plain text of a bold line), or a short line ("TDS:").
const HEADING = /^\s*(?:\*{1,2}([^*]+)\*{1,2}|_([^_]+)_|([A-Za-z][A-Za-z &/()-]{1,40}):?)\s*$/;
const BULLET = /^\s*(?:[-*•●]|\d+[.)])\s+/;

/**
 * An email's checklist: headings and bullets. Each bullet: its text, its topic
 * heading, and the item codes it names (a "Still outstanding" bullet names a
 * form, kept as FORM:<name>).
 */
function parseEmail(text) {
  const lines = bodyOnly(text).split('\n');
  let topic = '';
  let topicForm = '';
  const bullets = [];
  let last = null;
  for (const raw of lines) {
    const line = raw.replace(/ /g, ' ');
    if (!line.trim()) { last = null; continue; }
    // A wrapped bullet: Gmail's plain text breaks long lines and indents the rest (5132 Townsend's sent reply read as "reworded").
    if (last && !BULLET.test(line) && /^\s+\S/.test(line)) { last.text = norm(`${last.text} ${line}`); continue; }
    if (BULLET.test(line)) {
      const t = norm(line.replace(BULLET, ''));
      let codes = codesIn(t, topicForm);
      if (!codes.length && /outstanding|missing|still need|forms?/i.test(topic)) codes = [`FORM:${formName(t)}`];
      last = { text: t, topic, codes };
      bullets.push(last);
      continue;
    }
    last = null;
    const h = line.match(HEADING);
    const ht = h ? norm(h[1] || h[2] || h[3]) : '';
    if (h && !/^(hi|hello|thanks|thank you|megan)\b/i.test(ht)) {
      topic = ht.replace(/:$/, '');
      topicForm = ((topic.match(FORM_RX) || [])[1] || '').toUpperCase();
    }
  }
  return { bullets };
}

/**
 * PART 1: the record of what Keeva drafted. `composed` is lib/email-triage's
 * composeEmail result (topics, glance, held, auto, written); `body` the drafted
 * text. Buckets come from where each item landed.
 */
function buildRecord({ jobId, address, threadId = '', draftId = '', body, composed, createdAt = Date.now() }) {
  const parsed = parseEmail(body);
  const byRef = (h) => {
    const form = ((String(h.item || '').match(FORM_RX) || [])[1] || '').toUpperCase();
    return { item: h.item, why: h.why, detail: h.detail || '', codes: [...new Set([...codesIn(h.item), ...codesIn(`${h.item} ${h.why || ''} ${h.detail || ''}`, form, true)])] };
  };
  // The deal's facts behind each emailed bullet (why it was asked), matched by item code.
  const items = (composed && composed.items) || [];
  const factsFor = (codes) => {
    const hit = items.find((it) => codes.some((c) => codesIn(it.ref).some((k) => k === c || k.replace(/^[A-Z-]+ /, '') === c.replace(/^[A-Z-]+ /, ''))));
    return hit ? { issue: hit.issue, scan: !!hit.scan, reads: hit.reads || '', document: hit.document || '', reason: hit.reason || '' } : null;
  };
  return {
    jobId, address, threadId, draftId, createdAt,
    writer: composed && composed.written === false ? 'backup' : 'writer',
    hasAddendum: !!(composed && composed.hasAddendum),
    body: bodyOnly(body).trim(),
    bullets: parsed.bullets.map((b) => ({ ...b, bucket: 'must ask', facts: factsFor(b.codes) })),
    glance: ((composed && composed.glance) || []).map(byRef),
    held: ((composed && composed.held) || []).map(byRef),
    auto: ((composed && composed.auto) || []).map(byRef),
    compared: null,
  };
}

/*
  A READING MISS (Megan, 2026-12-03: "where Keeva simply failed to read
  something on the page or addendum"): Keeva said something was absent (no
  explanation, blank, not checked, not in the package) and the person removed
  the ask, so it was there; or the person added something Keeva never flagged
  at all. Saved, never a rule, never in the review.
*/
const ABSENCE = /\b(no explanation|not explained|nothing explain\w*|left blank|is blank|are blank|not (?:clearly )?(?:checked|marked|answered|provided|included|in the package)|neither (?:the )?yes nor|no attachment|missing|illegible|cannot be read|neither\b[^;\n]{0,90}\bnor\b[^;\n]{0,90}\b(?:describes?|mentions?|explains?|says?)|does(?:n't| not) (?:describe|mention|explain|address|say))\b/i;
function kindOf(c, facts) {
  if (c.type === 'DELETED' && ABSENCE.test(`${c.draftText} ${(facts && facts.reason) || ''}`)) return 'reading miss';
  if (c.type === 'ADDED' && c.bucket === 'not in the draft') return 'reading miss';
  return c.type === 'REWORDED' ? 'wording' : 'decision';
}

/** Rough word overlap, 0..1: "meaningfully different" is under 0.5. */
function similarity(a, b) {
  const words = (s) => new Set(lc(s).replace(/[^a-z0-9() ]/g, ' ').split(' ').filter((w) => w.length > 2));
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return 0;
  let same = 0;
  for (const w of A) if (B.has(w)) same++;
  return same / Math.max(A.size, B.size);
}

const sameCode = (a, b) => {
  if (a === b) return true;
  // "SPQ 7C" vs "7C" (no form on one side), "FORM:TRUST ADVISORY" vs "FORM:TRUST ADVISORY (ATTACHED)".
  const strip = (c) => c.replace(/^(?:[A-Z-]+\s)(?=\S)/, '');
  if (a.startsWith('FORM:') || b.startsWith('FORM:')) return a.startsWith('FORM:') && b.startsWith('FORM:') && (a.includes(b.slice(5)) || b.includes(a.slice(5)));
  return strip(a) === strip(b) && (!/\s/.test(a) || !/\s/.test(b));
};

/**
 * PART 2: compare the record with the sent email. Returns { corrections, summary }.
 * Each correction: { deal, jobId, code, type, draftText, sentText, bucket, status: 'pending' }.
 */
function compare(record, sentText) {
  const sent = parseEmail(sentText).bullets;
  const out = [];
  const used = new Set();
  // An FHDS item belongs to its section: "FHDS 2C(4)" is in "FHDS Section 2" (the held line names the section only).
  const sectionOf = (code) => { const m = code.match(/^FHDS (\d)/); return m ? `FHDS SECTION ${['', 'I', 'II', 'III'][Number(m[1])] || m[1]}` : ''; };
  const inList = (list, code) => (list || []).some((h) => h.codes.some((c) => sameCode(c, code) || (sectionOf(code) && (c === sectionOf(code) || c === sectionOf(code).replace(/SECTION [IV]+$/, `SECTION ${code.match(/^FHDS (\d)/)[1]}`)))));
  const bucketOf = (code) => {
    for (const [name, list] of [['glance', record.glance], ['held back', record.held], ['auto-resolved', record.auto]]) {
      if (inList(list, code)) return name;
    }
    return 'not in the draft';
  };
  for (const b of record.bullets) {
    const codes = b.codes.length ? b.codes : [`TEXT:${lc(b.text).slice(0, 40)}`];
    for (const code of codes) {
      let hit = sent.findIndex((s, i) => s.codes.some((c) => sameCode(c, code)) && (!used.has(i) || s.codes.length > 1));
      // The same line with no code read on one side (a heading the parser missed): matched by its wording.
      // Never between two real item codes: 7B and 7C read alike ("See attached") but are different questions.
      const looseOk = (codes) => !codes.length || codes.every((c) => c.startsWith('FORM:') || c.startsWith('TEXT:'));
      if (hit < 0 && looseOk([code])) hit = sent.findIndex((s, i) => !used.has(i) && looseOk(s.codes) && similarity(b.text, s.text) >= 0.6);
      if (hit < 0) { out.push({ code, type: 'DELETED', draftText: b.text, sentText: '', bucket: b.bucket }); continue; }
      used.add(hit);
      const sim = similarity(b.text, sent[hit].text);
      out.push({ code, type: sim < 0.5 ? 'REWORDED' : 'UNCHANGED', draftText: b.text, sentText: sent[hit].text, bucket: b.bucket });
    }
  }
  sent.forEach((s, i) => {
    if (used.has(i)) return;
    if (!s.codes.length) { out.push({ code: 'unmatched', type: 'ADDED', draftText: '', sentText: s.text, bucket: 'not in the draft' }); return; }
    if (s.codes.every((c) => c.startsWith('FORM:')) && record.bullets.some((b) => similarity(b.text, s.text) >= 0.6)) return;
    for (const code of s.codes) {
      if (record.bullets.some((b) => b.codes.some((c) => sameCode(c, code)))) continue;
      const bucket = bucketOf(code);
      const list = bucket === 'glance' ? record.glance : bucket === 'held back' ? record.held : bucket === 'auto-resolved' ? record.auto : [];
      const why = ((list || []).find((h) => inList([h], code)) || {}).why || '';
      out.push({ code, type: 'ADDED', draftText: '', sentText: s.text, bucket, why });
    }
  });
  const corrections = out.filter((c) => c.type !== 'UNCHANGED').map((c) => {
    const facts = (record.bullets.find((b) => b.codes.includes(c.code)) || {}).facts || null;
    return { deal: record.address, jobId: record.jobId, ...c, facts, hasAddendum: !!record.hasAddendum, kind: kindOf(c, facts), status: 'pending' };
  });
  const count = (t) => out.filter((c) => c.type === t).length;
  return { corrections, all: out, summary: { unchanged: count('UNCHANGED'), reworded: count('REWORDED'), deleted: count('DELETED'), added: count('ADDED') } };
}

module.exports = { buildRecord, parseEmail, codesIn, compare, similarity, bodyOnly, kindOf };
