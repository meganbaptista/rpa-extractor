// netlify/functions/lib/learn-digest.js
//
// PART 3, THE WEEKLY REVIEW (Megan, 2026-12-02/03). Short enough to read:
//   - No approvable item: NO draft at all.
//   - At most 3 items, one line each in plain words, with Approve and Reject.
//     Legally material and deleted must-ask items rank first; the rest wait
//     for next week (they stay pending).
//   - No "for your information" list and no table in the email: both are
//     saved (learn/weekly/<date>) and open from one link (learn-review).
//   - It ends with one sentence: this week's average number of items needing a
//     human decision, the target of 3, and last week's number.
// Only ever a Gmail DRAFT to megan@meganbaptista.com ("we dont want it to send").
//
// Approvable = a DELETED or ADDED item from a draft saved live. A record
// rebuilt from a stored run (Townsend, Easton) is never approvable; it is kept
// in the saved list, marked.

const { sign } = require('./learn-token');
const { MATERIAL } = require('./email-triage');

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
      if (await store.get(`learn/decision/${c.id}`, { type: 'json' }).catch(() => null)) continue;
      out.push({ ...c, deal: c.deal || rec.deal, jobId: c.jobId || rec.jobId });
    }
  }
  return out;
}

/** Same change and code on several deals: one line ("3 deals"). Codes added in ONE sent bullet: one line. */
function group(corrections) {
  const groups = new Map();
  for (const c of corrections) {
    const sameLine = c.type === 'ADDED' && c.code !== 'unmatched' && corrections.some((o) => o !== c && o.type === 'ADDED' && o.jobId === c.jobId && o.sentText === c.sentText);
    const key = sameLine ? `ADDEDLINE|${c.jobId}|${c.sentText}` : `${c.type}|${c.code}|${c.bucket}|${c.backfilled ? 'rebuilt' : 'live'}`;
    if (!groups.has(key)) groups.set(key, { type: c.type, code: c.code, codes: [], bucket: c.bucket, backfilled: !!c.backfilled, items: [] });
    const g = groups.get(key);
    g.items.push(c);
    if (!g.codes.includes(c.code)) g.codes.push(c.code);
  }
  return [...groups.values()];
}

const approvable = (g) => !g.backfilled && (g.type === 'DELETED' || g.type === 'ADDED');
// Legally material: the email's own list, plus hazards and legal matters a buyer must know (a landslide, a lawsuit, an easement).
const HAZARD = /\b(landslide|slide|subsidence|flood\w*|fire|earthquake|fault|lawsuits?|litigation|claims?|death|easements?|encroach\w*|boundary|liens?|zoning|violations?|lead|asbestos|radon|contaminat\w*)\b/i;
const material = (g) => g.items.some((c) => MATERIAL.test(`${c.draftText} ${c.sentText}`) || HAZARD.test(`${c.draftText} ${c.sentText}`));
/** Rank: legally material first, then a deleted must-ask, then the rest; more deals first within a rank. */
function rank(g) {
  return (material(g) ? 0 : 2) + (g.type === 'DELETED' && g.bucket === 'must ask' ? 0 : 1);
}

function codeWords(g) {
  if (g.code === 'unmatched') return 'a line with no question number';
  const codes = (g.codes.length ? g.codes : [g.code]).map((c) => c.replace(/^FORM:/, ''));
  return codes.length > 1 ? `${codes[0]}, ${codes.slice(1).map((c) => c.replace(/^[A-Z-]+ /, '')).join(', ')}` : codes[0];
}

/** One line in plain words. */
function line(g) {
  const dealCount = new Set(g.items.map((i) => i.jobId)).size;
  const where = dealCount > 1 ? `on ${dealCount} deals` : `on ${String(g.items[0].deal || '').split(',')[0]}`;
  const first = g.items[0];
  if (g.type === 'DELETED') {
    return { text: `${codeWords(g)} was removed before sending ${where} ("${short(first.draftText, 70)}").`, approve: 'Approve: Keeva should stop asking this in cases like this', reject: 'Reject: Edelyn was wrong, keep asking' };
  }
  if (g.type === 'ADDED') {
    const had = first.bucket === 'not in the draft' ? 'Keeva did not have it' : `Keeva had it in ${first.bucket === 'glance' ? 'Needs a human glance' : first.bucket}`;
    return { text: `${codeWords(g)} was added before sending ${where} (${had}).`, approve: 'Approve: Keeva should ask this in cases like this', reject: 'Reject: leave it as it is' };
  }
  return { text: `${codeWords(g)} was reworded before sending ${where}.`, approve: '', reject: '' };
}

/**
 * Items needing a human decision per deal (in the email + Needs a human glance
 * + held back), from each run's own summary line, with its finish time.
 */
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

/** "This week the average was 6.2 items needing a human decision per deal (target 3); last week it was 8.0." */
function closingSentence(rows, now) {
  const avg = (r) => (r.length ? r.reduce((s, x) => s + x.n, 0) / r.length : null);
  const thisWeek = avg(rows.filter((r) => r.at > now - 7 * DAY));
  const lastWeek = avg(rows.filter((r) => r.at <= now - 7 * DAY && r.at > now - 14 * DAY));
  const fmt = (x) => (x == null ? 'no deals' : x.toFixed(1));
  return `This week the average was ${fmt(thisWeek)} items needing a human decision per deal (target ${TARGET}); last week it was ${fmt(lastWeek)}.`;
}

/**
 * The digest, or { skip: true } when nothing is approvable. Saves the full
 * week (every pending change, rebuilt ones marked, and the per-deal table) to
 * learn/weekly/<date> and links it with one signed link.
 */
async function buildDigest({ store, J, base, now = Date.now(), corrections, counts }) {
  const all = group(corrections || await pendingCorrections(store));
  const rows = counts || await decisionCounts(store, J);
  const ready = all.filter(approvable).sort((a, b) => rank(a) - rank(b) || b.items.length - a.items.length);
  const date = new Date(now).toISOString().slice(0, 10);
  const saved = {
    at: now,
    shown: ready.slice(0, MAX_ITEMS).map((g) => line(g).text),
    waiting: ready.slice(MAX_ITEMS).map((g) => line(g).text),
    forInformation: all.filter((g) => !approvable(g)).map((g) => `${line(g).text}${g.backfilled ? ` (${REBUILT})` : ''}`),
    perDeal: rows.slice(-10),
    sentence: closingSentence(rows, now),
  };
  await store.setJSON(`learn/weekly/${date}`, saved);
  if (!ready.length) return { skip: true, saved };

  const items = [];
  for (const g of ready.slice(0, MAX_ITEMS)) {
    const l = line(g);
    const ids = g.items.map((c) => c.id);
    const a = await sign(store, { ids, decision: 'approve', type: g.type, label: l.text });
    const r = await sign(store, { ids, decision: 'reject', type: g.type, label: l.text });
    const link = (t, words) => `<a href="${base}/.netlify/functions/learn-decide?t=${encodeURIComponent(t)}">${esc(words)}</a>`;
    items.push(`<li style="margin:0 0 10px 0">${esc(l.text)}<br>${link(a, l.approve)} &nbsp;|&nbsp; ${link(r, l.reject)}</li>`);
  }
  const view = await sign(store, { view: date }, 14);
  const more = saved.waiting.length ? ` ${saved.waiting.length} more wait until next week.` : '';
  const html = `<ul style="padding-left:20px;margin:0 0 12px 0">${items.join('')}</ul>`
    + `<p style="margin:0 0 8px 0;color:#555;font-size:13px"><a href="${base}/.netlify/functions/learn-review?t=${encodeURIComponent(view)}">Everything else this week</a>.${esc(more)}</p>`
    + `<p style="margin:0">${esc(saved.sentence)}</p>`;
  const n = Math.min(ready.length, MAX_ITEMS);
  return { skip: false, subject: `Keeva: ${n} change${n === 1 ? '' : 's'} to approve`, html, saved, shown: n };
}

/** Make the digest a DRAFT to Megan's test address, or nothing when there is nothing to approve. Never sends. */
async function draftDigest({ store, J, gmail, base, now }) {
  const d = await buildDigest({ store, J, base, now });
  if (d.skip) return { skipped: 'nothing to approve this week' };
  const draft = await gmail.createDraft({ to: DIGEST_TO, subject: d.subject, htmlBody: d.html });
  return { draftId: draft && draft.id, subject: d.subject, shown: d.shown };
}

module.exports = { buildDigest, draftDigest, pendingCorrections, group, line, rank, closingSentence, DIGEST_TO, REBUILT, MAX_ITEMS, TARGET };
