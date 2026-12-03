// netlify/functions/lib/learn-digest.js
//
// PART 3, THE WEEKLY REVIEW (Megan, 2026-12-02/03). One email, made as a Gmail
// DRAFT addressed to megan@meganbaptista.com only ("we dont want it to send,
// only draft"). For each pending learned correction (lib/learn-compare), in
// plain words, what changed between Keeva's draft and what went out, and two
// one-tap links:
//   - a DELETED must-ask: "Approve: Keeva should stop asking this in cases like
//     this" / "Reject: Edelyn was wrong, keep asking" (a Reject also queues a
//     regression test that locks the question in, written by
//     `npm run export:learned`);
//   - an ADDED item: "Approve: Keeva should ask this in cases like this" /
//     "Reject: leave it as it is".
// Repeats are grouped ("3 deals"). A correction whose record was REBUILT from a
// stored run (Townsend, Easton) is shown, marked, and never approvable.
// Also: the last 10 deals' "items needing a human decision" (Part 5).

const { sign } = require('./learn-token');

const DIGEST_TO = 'megan@meganbaptista.com';
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const short = (s, n = 110) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trim()}...` : t; };
const REBUILT = 'rebuilt from stored run, may not match the draft that was edited';

/** Every pending correction, from every compared deal. */
async function pendingCorrections(store) {
  const { blobs } = await store.list({ prefix: 'learn/correction/' });
  const out = [];
  for (const b of blobs) {
    const rec = await store.get(b.key, { type: 'json', consistency: 'strong' }).catch(() => null);
    for (const c of (rec && rec.corrections) || []) {
      if (c.status !== 'pending' || !c.id) continue;
      const decided = await store.get(`learn/decision/${c.id}`, { type: 'json' }).catch(() => null);
      if (decided) continue;
      out.push({ ...c, deal: c.deal || rec.deal, jobId: c.jobId || rec.jobId });
    }
  }
  return out;
}

/** Same change, same code, same original bucket: one line, "N deals". Rebuilt ones are grouped apart. */
function group(corrections) {
  const groups = new Map();
  for (const c of corrections) {
    // Codes added in ONE sent bullet ("2C (4) - (6), (11), (12): missing responses") are one line.
    const sameLine = c.type === 'ADDED' && c.code !== 'unmatched' && corrections.some((o) => o !== c && o.type === 'ADDED' && o.jobId === c.jobId && o.sentText === c.sentText);
    const key = sameLine ? `ADDEDLINE|${c.jobId}|${c.sentText}` : `${c.type}|${c.code}|${c.bucket}|${c.backfilled ? 'rebuilt' : 'live'}`;
    if (!groups.has(key)) groups.set(key, { type: c.type, code: c.code, codes: [], bucket: c.bucket, backfilled: !!c.backfilled, items: [] });
    const g = groups.get(key);
    g.items.push(c);
    if (!g.codes.includes(c.code)) g.codes.push(c.code);
  }
  return [...groups.values()];
}

/** The plain-words line for a group. */
function sentence(g) {
  const first = g.items[0];
  const dealCount = new Set(g.items.map((i) => i.jobId)).size;
  const deals = dealCount > 1 ? ` (${dealCount} deals)` : ` (${first.deal})`;
  const codes = (g.codes && g.codes.length ? g.codes : [g.code]).map((c) => c.replace(/^FORM:/, ''));
  const code = g.code === 'unmatched' ? 'a line with no question number' : codes.length > 1 ? `${codes[0]}, ${codes.slice(1).map((c) => c.replace(/^[A-Z-]+ /, '')).join(', ')}` : codes[0];
  if (g.type === 'DELETED') {
    return {
      text: `Deleted before sending: ${code}${deals}. Keeva asked it because it was a ${first.bucket} item: "${short(first.draftText)}". Should Keeva stop asking this in cases like this?`,
      approve: 'Approve: Keeva should stop asking this in cases like this',
      reject: 'Reject: Edelyn was wrong, keep asking',
    };
  }
  if (g.type === 'ADDED') {
    const where = first.bucket === 'not in the draft' ? 'Keeva did not have it at all' : `Keeva had it under ${first.bucket === 'glance' ? 'Needs a human glance' : first.bucket}`;
    return {
      text: `Added before sending: ${code}${deals}. ${where}. Sent as: "${short(first.sentText)}". Should Keeva ask this in cases like this?`,
      approve: 'Approve: Keeva should ask this in cases like this',
      reject: 'Reject: leave it as it is',
    };
  }
  return { text: `Reworded before sending: ${code}${deals}. Keeva: "${short(first.draftText, 80)}" Sent: "${short(first.sentText, 80)}"`, approve: '', reject: '' };
}

/**
 * Part 5: the last 10 deals' items needing a human decision (in the email +
 * Needs a human glance + held back), and whether the writer or the backup
 * wording was used, from each run's own summary line.
 */
async function decisionTable(store, J) {
  const { blobs } = await store.list({ prefix: 'job/' });
  const rows = [];
  for (const b of blobs) {
    const job = await store.get(b.key, { type: 'json' }).catch(() => null);
    if (!job || job.status !== 'done' || !job.steps || !job.steps.finish) continue;
    const p = await J.getOut(store, job.id, 'payload').catch(() => null);
    if (!p || !p.email_summary) continue;
    const m = String(p.email_summary).match(/(\d+) checklist items? in this email, (\d+) items? held back/);
    if (!m) continue;
    rows.push({ at: job.steps.finish.finishedAt || job.createdAt, deal: p.property_address || job.address || '', n: Number(m[1]) + Number(m[2]), writer: /WORDING COULD NOT BE WRITTEN/.test(p.chase_email_body || '') ? 'backup' : 'writer' });
  }
  rows.sort((a, b) => a.at - b.at);
  const last = rows.slice(-10);
  const firstHalf = last.slice(0, Math.floor(last.length / 2));
  const secondHalf = last.slice(Math.floor(last.length / 2));
  const avg = (r) => (r.length ? r.reduce((s, x) => s + x.n, 0) / r.length : 0);
  // A trend needs at least 6 deals to mean anything.
  const trend = last.length >= 6 && avg(secondHalf) >= avg(firstHalf)
    ? `The number of items needing a human decision is not going down: the last ${secondHalf.length} deals average ${avg(secondHalf).toFixed(1)}, the ${firstHalf.length} before them ${avg(firstHalf).toFixed(1)}.`
    : '';
  return { rows: last, trend };
}

/** The digest: { subject, html, groups }. `opts.preview`: rebuilt items show their (inactive) choices too, for a sample. */
async function buildDigest({ store, J, base, now = Date.now(), preview = false }) {
  const corrections = await pendingCorrections(store);
  const groups = group(corrections).sort((a, b) => Number(a.backfilled) - Number(b.backfilled) || b.items.length - a.items.length);
  const table = await decisionTable(store, J);
  const date = new Date(now).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' });
  const parts = [`<p style="margin:0 0 10px 0">Here is what changed between Keeva's drafts and what went out this week. One tap on each line records your decision; nothing changes in Keeva until you approve it.</p>`];
  if (!groups.length) parts.push('<p>No changes waiting for a decision this week.</p>');
  for (const g of groups) {
    const s = sentence(g);
    let links = '';
    if (s.approve && !g.backfilled) {
      const ids = g.items.map((c) => c.id);
      // The page the link opens shows this label; the token carries no deal address or names.
      const label = `${g.type === 'DELETED' ? 'Deleted before sending' : 'Added before sending'}: ${(g.codes || [g.code]).map((c) => c.replace(/^FORM:/, '')).join(', ')}.`;
      const a = await sign(store, { ids, decision: 'approve', type: g.type, label });
      const r = await sign(store, { ids, decision: 'reject', type: g.type, label });
      links = `<br><a href="${base}/.netlify/functions/learn-decide?t=${encodeURIComponent(a)}">${esc(s.approve)}</a> &nbsp;|&nbsp; <a href="${base}/.netlify/functions/learn-decide?t=${encodeURIComponent(r)}">${esc(s.reject)}</a>`;
    } else if (s.approve && g.backfilled) {
      links = `<br><span style="color:#888">${esc(REBUILT)}: shown for your information, no rule can be made from it.${preview ? ` (Choices when approvable: "${esc(s.approve)}" | "${esc(s.reject)}")` : ''}</span>`;
    }
    parts.push(`<li style="margin:0 0 10px 0">${esc(s.text)}${links}</li>`);
  }
  if (groups.length) parts.splice(1, groups.length, `<ul style="padding-left:20px;margin:0 0 14px 0">${parts.slice(1).join('')}</ul>`);
  if (table.rows.length) {
    parts.push('<p style="margin:14px 0 4px 0"><strong>Items needing a human decision, last 10 deals</strong></p>');
    parts.push(`<table style="border-collapse:collapse;font-size:13px">${table.rows.map((r) => `<tr><td style="padding:2px 12px 2px 0">${esc(new Date(r.at).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' }))}</td><td style="padding:2px 12px 2px 0">${esc(r.deal.split(',')[0])}</td><td style="padding:2px 12px 2px 0;text-align:right">${r.n}</td><td style="padding:2px 0">${r.writer === 'backup' ? 'backup wording' : 'writer'}</td></tr>`).join('')}</table>`);
    if (table.trend) parts.push(`<p style="margin:8px 0 0 0;color:#b45309">${esc(table.trend)}</p>`);
  }
  const decidable = groups.filter((g) => !g.backfilled && (g.type === 'DELETED' || g.type === 'ADDED')).length;
  const info = groups.length - decidable;
  const subject = `Keeva weekly review: ${decidable} change${decidable === 1 ? '' : 's'} to decide${info ? `, ${info} for your information` : ''} (${date})`;
  return { subject, html: parts.join('\n'), groups, table, decidable };
}

/** Make the digest a DRAFT to Megan's test address. Never sends. */
async function draftDigest({ store, J, gmail, base, now, preview = false }) {
  const d = await buildDigest({ store, J, base, now, preview });
  const draft = await gmail.createDraft({ to: DIGEST_TO, subject: d.subject, htmlBody: d.html });
  return { draftId: draft && draft.id, subject: d.subject, groups: d.groups.length };
}

module.exports = { buildDigest, draftDigest, pendingCorrections, group, sentence, DIGEST_TO, REBUILT };
