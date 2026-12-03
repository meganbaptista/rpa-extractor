// netlify/functions/learn-decide.js
//
// THE WEEKLY REVIEW'S LINKS (Megan, 2026-12-02/03).
//   GET  /.netlify/functions/learn-decide?t=<signed token>
//        a confirmation page: what the change is, the CURRENT decision (if any),
//        and two buttons. Opening the page records NOTHING, so an email link
//        scanner that follows every link cannot decide anything.
//   POST /.netlify/functions/learn-decide   t=<token>&decision=approve|reject
//        only a button press records (or changes) the decision. It can be
//        changed as often as she likes until the link expires.
// The token (lib/learn-token) carries only correction ids, the suggested
// decision, a short label of what the change is, and an expiry.
// A Reject on a deleted question queues a regression test that locks the
// question in (`npm run export:learned`); an Approve queues the learned rule
// (Part 4). Nothing changes in the audit until those files are pushed.

const rt = require('./lib/intake-runtime');
const { verify } = require('./lib/learn-token');

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const html = (title, inner) => ({
  statusCode: 200,
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
    + '<body style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#222;line-height:1.45">'
    + `<h2 style="font-weight:600;margin:0 0 12px 0">${esc(title)}</h2>${inner}</body>`,
});
const expired = () => html('This link has expired', '<p>Nothing was recorded. The next weekly review will have a fresh link.</p>');

// A whole rule (lib/learn-rules: the same situation on 3+ deals) is decided as one (Megan, 2026-12-03).
const WORDS = {
  approve: { RULE: 'Approve this rule', DELETED: 'Approve: Keeva should stop asking this in cases like this', ADDED: 'Approve: Keeva should ask this in cases like this' },
  reject: { RULE: 'Reject this rule', DELETED: 'Reject: Edelyn was wrong, keep asking', ADDED: 'Reject: leave it as it is' },
};
const kindOf = (data) => (data.type === 'RULE' ? 'RULE' : data.type === 'ADDED' ? 'ADDED' : 'DELETED');
const keyOf = (data) => (data.rule ? `learn/rule-decision/${encodeURIComponent(data.rule)}` : null);

async function current(store, data) {
  if (keyOf(data)) return store.get(keyOf(data), { type: 'json', consistency: 'strong' }).catch(() => null);
  const all = await Promise.all(data.ids.map((id) => store.get(`learn/decision/${id}`, { type: 'json', consistency: 'strong' }).catch(() => null)));
  const known = all.filter(Boolean);
  return known.length ? known[known.length - 1] : null;
}

function form(token, data, now) {
  const type = kindOf(data);
  const button = (decision, primary) => `<button name="decision" value="${decision}" style="display:block;width:100%;margin:0 0 10px 0;padding:12px 14px;font-size:15px;border-radius:8px;cursor:pointer;${primary ? 'background:#1f6f5c;color:#fff;border:1px solid #1f6f5c' : 'background:#fff;color:#222;border:1px solid #bbb'}">${esc(WORDS[decision][type])}</button>`;
  const state = now
    ? `<p style="padding:8px 12px;background:#f3f4f6;border-radius:6px">Current decision: <strong>${now.decision === 'approve' ? 'Approved' : 'Rejected'}</strong> on ${esc(new Date(now.at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}. You can change it until this link expires.</p>`
    : '<p style="padding:8px 12px;background:#f3f4f6;border-radius:6px">No decision yet.</p>';
  return `<p>${esc(data.label || 'A change between Keeva\'s draft and what was sent.')}</p>${state}`
    + `<form method="post" action="/.netlify/functions/learn-decide"><input type="hidden" name="t" value="${esc(token)}">`
    + `${button('approve', data.decision === 'approve')}${button('reject', data.decision === 'reject')}</form>`
    + `<p style="color:#888;font-size:13px">This link works until ${esc(new Date(data.exp).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' }))}.</p>`;
}

exports.handler = async (event) => {
  rt.connect(event);
  const store = rt.jobStore();
  if (event.httpMethod === 'POST') {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
    const f = Object.fromEntries(new URLSearchParams(raw));
    const data = await verify(store, f.t);
    if (!data || !Array.isArray(data.ids) || !['approve', 'reject'].includes(f.decision)) return expired();
    const at = new Date().toISOString();
    if (keyOf(data)) {
      const before = await store.get(keyOf(data), { type: 'json', consistency: 'strong' }).catch(() => null);
      await store.setJSON(keyOf(data), {
        rule: data.rule, sentence: data.label, ids: data.ids, decision: f.decision, at,
        exported: before && before.decision === f.decision ? !!before.exported : false,
        history: [...((before && before.history) || []), { decision: f.decision, at }],
      });
    }
    for (const id of keyOf(data) ? [] : data.ids) {
      const before = await store.get(`learn/decision/${id}`, { type: 'json', consistency: 'strong' }).catch(() => null);
      const changed = before && before.decision !== f.decision;
      await store.setJSON(`learn/decision/${id}`, {
        id, decision: f.decision, at,
        // A changed decision is exported again; a test or rule already written for the old one is reported for removal.
        exported: before && !changed ? !!before.exported : false,
        previous: changed ? { decision: before.decision, at: before.at, file: before.file || '' } : (before && before.previous) || null,
        history: [...((before && before.history) || []), { decision: f.decision, at }],
      });
    }
    const words = WORDS[f.decision][kindOf(data)];
    const after = kindOf(data) === 'RULE'
      ? (f.decision === 'approve' ? 'It becomes a rule once it and its test are exported and pushed.' : 'Keeva keeps doing what it does today; this rule will not be offered again.')
      : (f.decision === 'approve' ? 'It becomes a rule once the rule and its test are exported and pushed.' : 'Keeva keeps doing this, and a test will lock it in once it is exported and pushed.');
    return html(f.decision === 'approve' ? 'Approved' : 'Rejected',
      `<p>Recorded: <strong>${esc(words)}</strong>.</p><p>${after}</p>`
      + `<p><a href="/.netlify/functions/learn-decide?t=${encodeURIComponent(f.t)}">Change this decision</a></p>`);
  }
  const token = (event.queryStringParameters || {}).t;
  const data = await verify(store, token);
  if (!data || !Array.isArray(data.ids)) return expired();
  return html('Confirm your decision', form(token, data, await current(store, data)));
};
