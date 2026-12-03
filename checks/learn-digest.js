// checks/learn-digest.js
//
// PART 3 (2026-12-03): the weekly review, built from corrections in memory.
// Grouping, the plain words and the two choices, links only for live drafts,
// "rebuilt from stored run" on the others, signed links that record a decision,
// and the digest is only ever a draft to megan@meganbaptista.com. No network.
//   node checks/learn-digest.js

const assert = require('assert');
const D = require('../netlify/functions/lib/learn-digest');
const T = require('../netlify/functions/lib/learn-token');
const decide = require('../netlify/functions/learn-decide');
const rt = require('../netlify/functions/lib/intake-runtime');

// An in-memory store with the Blobs calls the code uses.
const mem = new Map();
const store = {
  async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; },
  async setJSON(k, v) { mem.set(k, JSON.stringify(v)); },
  async list({ prefix }) { return { blobs: [...mem.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; },
};
const J = { getOut: async () => null };
const c = (jobId, deal, type, code, bucket, extra = {}) => ({ id: `${jobId}-${code}`.replace(/\W/g, ''), deal, jobId, type, code, bucket, draftText: `${code}: marked Yes, nothing attached`, sentText: type === 'ADDED' ? `${code}: please answer` : '', status: 'pending', backfilled: false, ...extra });

(async () => {
  await store.setJSON('learn/correction/a', { deal: '1 A St', jobId: 'a', corrections: [c('a', '1 A St', 'DELETED', 'SPQ 7B', 'must ask'), c('a', '1 A St', 'ADDED', 'FHDS 3C(2)', 'glance')] });
  await store.setJSON('learn/correction/b', { deal: '2 B St', jobId: 'b', corrections: [c('b', '2 B St', 'DELETED', 'SPQ 7B', 'must ask')] });
  // Five codes added in one sent bullet are one line.
  await store.setJSON('learn/correction/f', { deal: '4 F St', jobId: 'f', corrections: ['2C(4)', '2C(5)', '2C(6)'].map((x) => c('f', '4 F St', 'ADDED', `FHDS ${x}`, 'held back', { backfilled: true, sentText: '2C (4) - (6): missing responses' })) });
  await store.setJSON('learn/correction/old', { deal: '3 Old St', jobId: 'old', corrections: [c('old', '3 Old St', 'DELETED', 'SPQ 7A', 'must ask', { backfilled: true })] });

  const d = await D.buildDigest({ store, J, base: 'https://example.test' });
  const html = d.html;
  assert.strictEqual(d.groups.length, 4, 'SPQ 7B on two deals is one line, and one sent bullet is one line');
  assert.ok(/FHDS 2C\(4\), 2C\(5\), 2C\(6\)/.test(d.html), 'listed together');
  assert.ok(/2 changes to decide, 2 for your information/.test(d.subject), `the subject counts only what can be decided: ${d.subject}`);
  assert.ok(/Deleted before sending: SPQ 7B \(2 deals\)/.test(html), 'grouped, in plain words');
  assert.ok(html.includes('Approve: Keeva should stop asking this in cases like this') && html.includes('Reject: Edelyn was wrong, keep asking'), 'a deleted must-ask has her two choices');
  assert.ok(html.includes('Approve: Keeva should ask this in cases like this'), 'an added item has its own choices');
  assert.ok(html.includes(D.REBUILT), 'a rebuilt record is marked');
  const oldLine = html.split('<li').find((l) => l.includes('SPQ 7A'));
  assert.ok(!/learn-decide/.test(oldLine), 'and has no links: it can never become a rule');
  assert.ok(!/1 A St|2 B St/.test((html.match(/href="[^"]+"/g) || []).join(' ')), 'no deal data in a link');

  // A link records the decision; a forged one does not.
  rt.connect = () => {};
  rt.jobStore = () => store;
  const link = decodeURIComponent((html.match(/learn-decide\?t=([^"]+)"/) || [])[1]);
  const decisions = () => [...mem.keys()].filter((k) => k.startsWith('learn/decision/'));
  // Opening the link (a GET, what an email scanner does) records NOTHING: it shows the page with both buttons.
  const page = await decide.handler({ httpMethod: 'GET', queryStringParameters: { t: link } });
  assert.ok(/Confirm your decision/.test(page.body) && /No decision yet/.test(page.body) && (page.body.match(/<button/g) || []).length === 2, 'a confirmation page with two buttons');
  assert.strictEqual(decisions().length, 0, 'opening the link records nothing');
  // Only the button's POST records it.
  const post = (decision, t = link) => decide.handler({ httpMethod: 'POST', body: new URLSearchParams({ t, decision }).toString() });
  assert.ok(/Rejected/.test((await post('reject')).body), 'the button records the decision');
  assert.ok(decisions().length > 0);
  const again = await decide.handler({ httpMethod: 'GET', queryStringParameters: { t: link } });
  assert.ok(/Current decision: <strong>Rejected/.test(again.body), 'the page shows the current decision');
  await post('approve');
  const rec = JSON.parse(mem.get(decisions()[0]));
  assert.strictEqual(rec.decision, 'approve', 'a decision can be changed');
  assert.strictEqual(rec.previous.decision, 'reject', 'and the change is kept');
  assert.ok(/expired/.test((await post('approve', `${link.split('.')[0]}.forged`)).body), 'a forged link records nothing');
  const old = await T.sign(store, { ids: ['x'], decision: 'approve', type: 'DELETED' }, -1);
  assert.ok(/expired/.test((await post('approve', old)).body), 'an expired link records nothing');

  // Decided corrections leave the next digest.
  const next = await D.buildDigest({ store, J, base: 'https://example.test' });
  assert.ok(next.groups.length < d.groups.length, 'a decided change is not asked again');

  // Only ever a draft, only to her test address.
  let drafted = null;
  const gmail = { createDraft: async (x) => { drafted = x; return { id: 'd1' }; }, send: () => { throw new Error('never sends'); } };
  await D.draftDigest({ store, J, gmail, base: 'https://example.test' });
  assert.strictEqual(drafted.to, 'megan@meganbaptista.com');
  console.log('learn-digest: grouped, plain words, two choices, links only for live drafts, rebuilt ones marked, signed links record decisions, draft-only to the test address');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
