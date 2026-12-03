// netlify/functions/learn-decide.js
//
// ONE TAP FROM THE WEEKLY REVIEW (Megan, 2026-12-02/03).
//   GET /.netlify/functions/learn-decide?t=<signed token>
// The token (lib/learn-token) carries only correction ids, the decision and an
// expiry. Records the decision under learn/decision/<id> and shows a short page.
// A Reject on a deleted question also queues a regression test that locks the
// question in (written into the repo by `npm run export:learned`); an Approve
// queues the learned rule the same way (Part 4). Nothing changes in the audit
// until those files are committed and pushed.

const rt = require('./lib/intake-runtime');
const { verify } = require('./lib/learn-token');

const page = (title, body) => ({
  statusCode: 200,
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:520px;margin:48px auto;padding:0 20px;color:#222"><h2 style="font-weight:600">${title}</h2><p>${body}</p></body>`,
});

exports.handler = async (event) => {
  rt.connect(event);
  const store = rt.jobStore();
  const data = await verify(store, (event.queryStringParameters || {}).t);
  if (!data || !Array.isArray(data.ids) || !['approve', 'reject'].includes(data.decision)) {
    return page('This link has expired', 'Nothing was recorded. The next weekly review will have a fresh link.');
  }
  const at = new Date().toISOString();
  for (const id of data.ids) {
    await store.setJSON(`learn/decision/${id}`, { id, decision: data.decision, at, exported: false });
  }
  return data.decision === 'approve'
    ? page('Approved', 'Recorded. It becomes a rule once the new rule and its test are exported and pushed.')
    : page('Rejected', 'Recorded. Keeva keeps doing this, and a test will lock it in once it is exported and pushed.');
};
