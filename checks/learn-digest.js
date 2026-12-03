// checks/learn-digest.js
//
// PART 3 (Megan, 2026-12-03): the weekly review, short. No approvable item: no
// draft. At most 3 items, one line each, Approve and Reject, legally material
// and deleted must-ask first, the rest wait. No list or table in the email
// (saved, viewable). One closing sentence with this week's average, the target
// of 3 and last week's. Scanner-safe links that record only on a button.
// Only ever a draft to megan@meganbaptista.com. No network.
//   node checks/learn-digest.js

const assert = require('assert');
const D = require('../netlify/functions/lib/learn-digest');
const T = require('../netlify/functions/lib/learn-token');
const { EXAMPLE_CORRECTIONS, EXAMPLE_COUNTS } = require('../netlify/functions/lib/learn-example');
const decide = require('../netlify/functions/learn-decide');
const review = require('../netlify/functions/learn-review');
const rt = require('../netlify/functions/lib/intake-runtime');

const mem = new Map();
const store = {
  async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; },
  async setJSON(k, v) { mem.set(k, JSON.stringify(v)); },
  async list({ prefix }) { return { blobs: [...mem.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; },
};
rt.connect = () => {};
rt.jobStore = () => store;
const J = { getOut: async () => null };
const base = 'https://example.test';

(async () => {
  // The example week: 5 approvable groups (SPQ 7B on 2 deals is one).
  const d = await D.buildDigest({ store, J, base, corrections: EXAMPLE_CORRECTIONS, counts: EXAMPLE_COUNTS });
  assert.strictEqual(d.skip, false);
  const lines = d.html.split('<li').slice(1);
  assert.strictEqual(lines.length, 3, 'at most 3 items');
  assert.ok(/TDS C7/.test(lines[0]), 'legally material first (a landslide)');
  assert.ok(lines.every((l) => /Approve:/.test(l) && /Reject:/.test(l)), 'each item has Approve and Reject');
  assert.ok(/SPQ 7B was removed before sending on 2 deals/.test(d.html), 'repeats are one line, in plain words');
  assert.ok(/2 more wait until next week/.test(d.html), 'the rest carry to next week');
  assert.ok(!/<table/.test(d.html) && !/for your information/i.test(d.html), 'no table and no for-your-information list in the email');
  assert.ok(/This week the average was 5\.0 items needing a human decision per deal \(target 3\); last week it was 8\.0\./.test(d.html), `one closing sentence: ${d.saved.sentence}`);
  assert.strictEqual(d.subject, 'Keeva: 3 changes to approve');

  // Saved and viewable.
  const view = decodeURIComponent((d.html.match(/learn-review\?t=([^"]+)"/) || [])[1]);
  const page = await review.handler({ queryStringParameters: { t: view } });
  assert.ok(/Waiting until next week/.test(page.body) && /<table/.test(page.body), 'the rest and the table open from the link');

  // The empty case: only rebuilt items, no draft at all.
  let drafted = null;
  const gmail = { createDraft: async (x) => { drafted = x; return { id: 'd1' }; } };
  const empty = await D.buildDigest({ store, J, base, corrections: EXAMPLE_CORRECTIONS.map((c) => ({ ...c, backfilled: true })), counts: EXAMPLE_COUNTS });
  assert.strictEqual(empty.skip, true, 'nothing approvable: no digest');
  assert.ok(empty.saved.forInformation.every((x) => x.includes(D.REBUILT)), 'rebuilt items are kept, marked');
  const bare = { get: async () => null, setJSON: async () => undefined, list: async () => ({ blobs: [] }) };
  const none = await D.draftDigest({ store: bare, J, gmail, base });
  assert.ok(none.skipped && drafted === null, 'and no draft is made');

  // A link records only on the button (a scanner's GET records nothing), and can be changed.
  const link = decodeURIComponent((d.html.match(/learn-decide\?t=([^"]+)"/) || [])[1]);
  const decisions = () => [...mem.keys()].filter((k) => k.startsWith('learn/decision/'));
  const get = await decide.handler({ httpMethod: 'GET', queryStringParameters: { t: link } });
  assert.ok(/Confirm your decision/.test(get.body) && (get.body.match(/<button/g) || []).length === 2 && decisions().length === 0, 'opening the link records nothing');
  const post = (decision, t = link) => decide.handler({ httpMethod: 'POST', body: new URLSearchParams({ t, decision }).toString() });
  await post('reject');
  assert.ok(/Current decision: <strong>Rejected/.test((await decide.handler({ httpMethod: 'GET', queryStringParameters: { t: link } })).body), 'the page shows the current decision');
  await post('approve');
  assert.strictEqual(JSON.parse(mem.get(decisions()[0])).decision, 'approve', 'a decision can be changed');
  assert.ok(/expired/.test((await post('approve', `${link.split('.')[0]}.forged`)).body), 'a forged link records nothing');
  assert.ok(/expired/.test((await post('approve', await T.sign(store, { ids: ['x'], decision: 'approve' }, -1))).body), 'an expired link records nothing');

  // Only ever a draft to her test address.
  const one = { ...EXAMPLE_CORRECTIONS[3], id: 'only-one' };
  const live = {
    get: async (k) => (k === 'learn/correction/x' ? { deal: 'x', jobId: 'x', corrections: [one] } : await store.get(k)),
    setJSON: store.setJSON,
    list: async ({ prefix }) => (prefix === 'learn/correction/' ? { blobs: [{ key: 'learn/correction/x' }] } : { blobs: [] }),
  };
  const real = await D.draftDigest({ store: live, J, gmail, base });
  assert.ok(real.draftId && drafted.to === 'megan@meganbaptista.com', 'draft-only, to the test address');
  console.log('learn-digest: no draft when nothing is approvable; 3 one-line items ranked, the rest wait; no table or list in the email (saved, viewable); one closing sentence; scanner-safe, changeable decisions; draft-only to the test address');
})().catch((e) => { console.error('FAIL', e.stack); process.exit(1); });
