// netlify/functions/lib/learn-digest.js
//
// PART 3, THE WEEKLY REVIEW (Megan, 2026-12-02/03). Only RULE CANDIDATES go in
// it: the same item code in the same situation corrected on 3 or more deals
// (lib/learn-rules), written as the situation, "When X, then Y", with the
// number of deals behind it and Approve / Reject on the whole rule. At most 3;
// the rest wait. A correction from one deal is never in it (it becomes that
// deal's pinned test); a reading miss is never in it (saved only).
//   - No candidate: NO draft at all.
//   - No table or list in the email: the week (candidates waiting, one-deal
//     corrections, reading misses, rewordings, items per deal) is saved under
//     learn/weekly/<date> and opens from one link (learn-review).
//   - It ends with one sentence: this week's average number of items needing a
//     human decision, the target of 3, and last week's number.
// Only ever a Gmail DRAFT to megan@meganbaptista.com.

const { sign } = require('./learn-token');
const { candidates } = require('./learn-rules');

const DIGEST_TO = 'megan@meganbaptista.com';
const TARGET = 3;
const MAX_ITEMS = 3;
const REBUILT = 'rebuilt from stored run, may not match the draft that was edited';
const DAY = 86400000;
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const short = (s, n = 90) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trim()}...` : t; };

/** Every pending correction not yet decided, from every compared deal. */
async function pendingCorrections(store) {
  const { blobs } = await store.list({ prefix: 'learn/correction/' });
  const out = [];
  for (const b of blobs) {
    const rec = await store.get(b.key, { type: 'json', consistency: 'strong' }).catch(() => null);
    for (const c of (rec && rec.corrections) || []) {
      if (c.status !== 'pending' || !c.id) continue;
      out.push({ ...c, deal: c.deal || rec.deal, jobId: c.jobId || rec.jobId });
    }
  }
  return out;
}

/** Items needing a human decision per deal (email + glance + held back), from each run's summary line. */
async function decisionCounts(store, J) {
  const { blobs } = await store.list({ prefix: 'job/' });
  const rows = [];
  for (const b of blobs) {
    const job = await store.get(b.key, { type: 'json' }).catch(() => null);
    if (!job || job.status !== 'done' || !job.steps || !job.steps.finish) continue;
    const p = await J.getOut(store, job.id, 'payload').catch(() => null);
    const m = p && String(p.email_summary || '').match(/(\d+) checklist items? in this email, (\d+) items? held back/);
    if (!m) continue;
    rows.push({ at: job.steps.finish.finishedAt || job.createdAt, deal: p.property_address || job.address || '', n: Number(m[1]) + Number(m[2]), writer: /WORDING COULD NOT BE WRITTEN/.test(p.chase_email_body || '') ? 'backup' : 'writer' });
  }
  return rows.sort((a, b) => a.at - b.at);
}

function closingSentence(rows, now) {
  const avg = (r) => (r.length ? r.reduce((s, x) => s + x.n, 0) / r.length : null);
  const thisWeek = avg(rows.filter((r) => r.at > now - 7 * DAY));
  const lastWeek = avg(rows.filter((r) => r.at <= now - 7 * DAY && r.at > now - 14 * DAY));
  const fmt = (x) => (x == null ? 'no deals' : x.toFixed(1));
  return `This week the average was ${fmt(thisWeek)} items needing a human decision per deal (target ${TARGET}); last week it was ${fmt(lastWeek)}.`;
}

const describe = (c) => `${String(c.deal || '').split(',')[0]}: ${c.code.replace(/^FORM:/, '')} ${c.type === 'DELETED' ? 'removed' : c.type === 'ADDED' ? 'added' : 'reworded'} ("${short(c.draftText || c.sentText, 70)}")${c.backfilled ? ` (${REBUILT})` : ''}`;

/**
 * The digest, or { skip: true } when there is no rule candidate. `corrections`
 * and `counts` can be passed (the sample); otherwise they are read.
 */
async function buildDigest({ store, J, base, now = Date.now(), corrections, counts }) {
  const all = corrections || await pendingCorrections(store);
  const rows = counts || await decisionCounts(store, J);
  // A candidate already decided is not asked again.
  const fresh = [];
  for (const cand of candidates(all)) {
    if (!(await store.get(`learn/rule-decision/${encodeURIComponent(cand.key)}`, { type: 'json' }).catch(() => null))) fresh.push(cand);
  }
  const inRule = new Set(fresh.flatMap((c) => c.ids));
  const date = new Date(now).toISOString().slice(0, 10);
  const saved = {
    at: now,
    candidates: fresh.slice(0, MAX_ITEMS).map((c) => `${c.sentence} (seen on ${c.deals} deals)`),
    waiting: fresh.slice(MAX_ITEMS).map((c) => `${c.sentence} (seen on ${c.deals} deals)`),
    oneDeal: all.filter((c) => c.kind === 'decision' && !inRule.has(c.id)).map(describe),
    readingMisses: all.filter((c) => c.kind === 'reading miss').map(describe),
    rewordings: all.filter((c) => c.kind === 'wording').map(describe),
    perDeal: rows.slice(-10),
    sentence: closingSentence(rows, now),
  };
  await store.setJSON(`learn/weekly/${date}`, saved);
  if (!fresh.length) return { skip: true, saved };

  const items = [];
  for (const cand of fresh.slice(0, MAX_ITEMS)) {
    const label = `${cand.sentence} (seen on ${cand.deals} deals)`;
    const a = await sign(store, { rule: cand.key, ids: cand.ids, decision: 'approve', type: 'RULE', label });
    const r = await sign(store, { rule: cand.key, ids: cand.ids, decision: 'reject', type: 'RULE', label });
    const link = (t, words) => `<a href="${base}/.netlify/functions/learn-decide?t=${encodeURIComponent(t)}">${esc(words)}</a>`;
    items.push(`<li style="margin:0 0 10px 0">${esc(cand.sentence)} <span style="color:#555">Seen on ${cand.deals} deals.</span><br>${link(a, 'Approve this rule')} &nbsp;|&nbsp; ${link(r, 'Reject this rule')}</li>`);
  }
  const view = await sign(store, { view: date }, 14);
  const more = saved.waiting.length ? ` ${saved.waiting.length} more wait until next week.` : '';
  const html = `<ul style="padding-left:20px;margin:0 0 12px 0">${items.join('')}</ul>`
    + `<p style="margin:0 0 8px 0;color:#555;font-size:13px"><a href="${base}/.netlify/functions/learn-review?t=${encodeURIComponent(view)}">Everything else this week</a>.${esc(more)}</p>`
    + `<p style="margin:0">${esc(saved.sentence)}</p>`;
  const n = Math.min(fresh.length, MAX_ITEMS);
  return { skip: false, subject: `Keeva: ${n} rule${n === 1 ? '' : 's'} to approve`, html, saved, shown: n };
}

/** Make the digest a DRAFT to Megan's test address, or nothing when there is no candidate. Never sends. */
async function draftDigest({ store, J, gmail, base, now }) {
  const d = await buildDigest({ store, J, base, now });
  if (d.skip) return { skipped: 'no rule candidate this week' };
  const draft = await gmail.createDraft({ to: DIGEST_TO, subject: d.subject, htmlBody: d.html });
  return { draftId: draft && draft.id, subject: d.subject, shown: d.shown };
}

module.exports = { buildDigest, draftDigest, pendingCorrections, closingSentence, DIGEST_TO, REBUILT, MAX_ITEMS, TARGET };
