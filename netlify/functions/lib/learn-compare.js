// netlify/functions/lib/learn-compare.js
//
// PART 2 (Megan, 2026-12-02): for a saved draft record (learn/draft/<jobId>),
// find the reply actually sent in the same Gmail thread and compare it per item
// code (lib/draft-record). Every difference is saved as a learned correction,
// status "pending", under learn/correction/<jobId>. Nothing is applied, nothing
// is sent: Gmail is only READ, server-side.
//
// Edelyn's Slack audit notes are NOT read: this site has no Slack connection
// that reads messages (only an outgoing alert hook), and Megan said not to build
// one. Every result says so.

const R = require('./draft-record');

const SLACK_NOTE = 'Slack not read: there is no Slack connection that reads messages, so Edelyn\'s audit notes were skipped.';
const DAY = 24 * 3600 * 1000;

/** Our mailbox's domain, from the Netlify setting the Gmail helper already uses (never written in code). */
function ourDomain() {
  const box = String(process.env.GMAIL_IMPERSONATE_SUBJECT || process.env.GOOGLE_IMPERSONATE_SUBJECT || '').toLowerCase().trim();
  return box.split('@')[1] || '';
}

/** The first reply WE sent in the thread after the draft was made (not a draft), or null. */
async function sentReply(gmail, record) {
  const domain = ourDomain();
  if (!domain || !record.threadId) return null;
  const msgs = await gmail.getThreadMessages(record.threadId);
  const ours = msgs.filter((m) => Number(m.internalDate) > Number(record.createdAt || 0)
    && String((m.headers && m.headers.from) || '').toLowerCase().includes(domain)
    && !(m.labelIds || []).includes('DRAFT'));
  return ours.length ? { at: Number(ours[0].internalDate), text: ours[0].newestText || ours[0].bodyText || '' } : null;
}

/**
 * Compare one record. Returns { status, corrections, summary }. status:
 * 'compared' | 'no reply yet' | 'no reply sent' (2 weeks with no reply: stop looking).
 */
async function compareOne({ store, gmail, record, now = Date.now() }) {
  const reply = await sentReply(gmail, record);
  if (!reply) {
    const status = now - Number(record.createdAt || 0) > 14 * DAY ? 'no reply sent' : 'no reply yet';
    return { status, corrections: [], summary: null, slack: SLACK_NOTE };
  }
  const res = R.compare(record, reply.text);
  const out = { status: 'compared', sentAt: reply.at, corrections: res.corrections, all: res.all, summary: res.summary, writer: record.writer, slack: SLACK_NOTE };
  await store.setJSON(`learn/correction/${record.jobId}`, { deal: record.address, jobId: record.jobId, comparedAt: now, ...out });
  return out;
}

/** The daily pass: every record at least 24 hours old that has not been compared, within a time budget. */
async function compareDue({ store, gmail, now = Date.now(), budgetMs = 20000, log = console.log }) {
  const started = Date.now();
  const { blobs } = await store.list({ prefix: 'learn/draft/' });
  const done = [];
  for (const b of blobs) {
    if (Date.now() - started > budgetMs) break;
    const record = await store.get(b.key, { type: 'json', consistency: 'strong' }).catch(() => null);
    if (!record || (record.compared && record.compared.status !== 'no reply yet')) continue;
    if (now - Number(record.createdAt || 0) < DAY) continue;
    try {
      const r = await compareOne({ store, gmail, record, now });
      record.compared = { status: r.status, at: now, summary: r.summary };
      await store.setJSON(b.key, record);
      done.push(`${record.address}: ${r.status}${r.summary ? ` (${r.summary.deleted} deleted, ${r.summary.added} added, ${r.summary.reworded} reworded)` : ''}`);
    } catch (err) {
      log(`[learn-compare] ${record.address}: ${err.message}`);
    }
  }
  return done;
}

/**
 * A record for a job made BEFORE records were kept (Townsend, Easton): built
 * from its stored payload. The held and glance lines carry only their summary
 * text, so buckets are best-effort.
 */
function recordFromPayload(job, payload) {
  const lines = (s) => String(s || '').split('\n').filter(Boolean).map((l) => {
    const i = l.indexOf(': ');
    return i > 0 ? { item: l.slice(0, i), why: l.slice(i + 2) } : { item: l, why: '' };
  });
  return R.buildRecord({
    jobId: job.id,
    address: payload.property_address || job.address || '',
    threadId: (job.source && job.source.threadId) || '',
    body: payload.chase_email_body || '',
    composed: payload.email_record || {
      written: !/WORDING COULD NOT BE WRITTEN/.test(payload.chase_email_body || ''),
      glance: lines(payload.needs_glance_lines), held: lines(payload.held_back_lines), auto: lines(payload.auto_resolved_lines),
    },
    // When the email step finished (the draft's moment), not when the job last changed: Townsend's reply at 5:55 PM
    // came before the job's final update and was read as "no reply yet" (2026-12-03).
    createdAt: (job.steps && job.steps.finish && job.steps.finish.finishedAt) || job.createdAt,
  });
}

module.exports = { compareOne, compareDue, recordFromPayload, SLACK_NOTE };
