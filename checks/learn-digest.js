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
  await store.setJSON('learn/correction/old', { deal: '3 Old St', jobId: 'old', corrections: [c('old', '3 Old St', 'DELETED', 'SPQ 7A', 'must ask', { backfilled: true })] });

  const d = await D.buildDigest({ store, J, base: 'https://example.test' });
  const html = d.html;
  assert.strictEqual(d.groups.length, 3, 'SPQ 7B on two deals is one line');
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
  const link = (html.match(/learn-decide\?t=([^"]+)"/) || [])[1];
  const res = await decide.handler({ queryStringParameters: { t: decodeURIComponent(link) } });
  assert.ok(/Approved|Rejected/.test(res.body), 'one tap shows a confirmation');
  assert.ok([...mem.keys()].some((k) => k.startsWith('learn/decision/')), 'and records the decision');
  const bad = await decide.handler({ queryStringParameters: { t: `${decodeURIComponent(link).split('.')[0]}.forged` } });
  assert.ok(/expired/.test(bad.body), 'a forged link records nothing');
  const expired = await T.sign(store, { ids: ['x'], decision: 'approve' }, -1);
  assert.ok(/expired/.test((await decide.handler({ queryStringParameters: { t: expired } })).body), 'an expired link records nothing');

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
