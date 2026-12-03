// checks/learn-digest.js
//
// PART 3, REDESIGNED (Megan, 2026-12-03): one deal never makes a rule. A rule
// candidate needs the same item code AND the same situation on 3+ deals, and is
// written as "When X, then Y". The review shows only candidates (at most 3),
// Approve/Reject on the whole rule, "seen on N deals". Reading misses and
// one-deal corrections are saved, never in the email. No candidate: no draft.
// Scanner-safe links; draft-only to megan@meganbaptista.com. No network.
//   node checks/learn-digest.js

const assert = require('assert');
const D = require('../netlify/functions/lib/learn-digest');
const L = require('../netlify/functions/lib/learn-rules');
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
  // Candidates: only SPQ 7C qualifies (same code, same situation, 3 deals).
  const cands = L.candidates(EXAMPLE_CORRECTIONS);
  assert.strictEqual(cands.length, 1, 'one candidate');
  assert.strictEqual(cands[0].deals, 3);
  assert.strictEqual(cands[0].sentence, 'When SPQ 7C is marked Yes with no explanation on the form, the package has an addendum and both reads agree, then Keeva stops asking it.', cands[0].sentence);
  assert.ok(!cands.some((c) => c.code === 'SPQ 13E'), 'the same code in different situations is not a rule');
  assert.ok(!cands.some((c) => c.code === 'SPQ 7D'), 'one deal is never a rule');
  assert.ok(!cands.some((c) => c.code === 'SPQ 7B'), 'a reading miss is never a rule');
  assert.strictEqual(L.candidates(EXAMPLE_CORRECTIONS.map((c) => ({ ...c, backfilled: true }))).length, 0, 'rebuilt records never make a rule');
  assert.strictEqual(L.candidates(EXAMPLE_CORRECTIONS.filter((c) => c.id !== 'example-a3')).length, 0, 'two deals are not enough');

  // The review: the rule as the situation, seen on 3 deals, Approve/Reject on the whole rule; nothing else.
  const d = await D.buildDigest({ store, J, base, corrections: EXAMPLE_CORRECTIONS, counts: EXAMPLE_COUNTS });
  assert.strictEqual(d.skip, false);
  const lines = d.html.split('<li').slice(1);
  assert.strictEqual(lines.length, 1, 'only rule candidates are shown');
  assert.ok(/When SPQ 7C is marked Yes with no explanation on the form/.test(lines[0]) && /Seen on 3 deals/.test(lines[0]), 'worded as the situation, with its deal count');
  assert.ok(/Approve this rule/.test(lines[0]) && /Reject this rule/.test(lines[0]), 'Approve and Reject on the whole rule');
  assert.ok(!/SPQ 7D|SPQ 13E|SPQ 7B/.test(d.html), 'one-deal corrections and reading misses are not in the email');
  assert.ok(!/<table/.test(d.html), 'no table in the email');
  assert.ok(/This week the average was 5\.0 items needing a human decision per deal \(target 3\); last week it was 8\.0\./.test(d.html), 'one closing sentence');
  assert.strictEqual(d.subject, 'Keeva: 1 rule to approve');
  assert.ok(d.saved.oneDeal.some((x) => x.includes('SPQ 7D')) && d.saved.readingMisses.some((x) => x.includes('SPQ 7B')), 'one-deal corrections and reading misses are saved');

  // Saved and viewable.
  const view = decodeURIComponent((d.html.match(/learn-review\?t=([^"]+)"/) || [])[1]);
  const page = await review.handler({ queryStringParameters: { t: view } });
  assert.ok(/One-deal corrections/.test(page.body) && /Reading misses/.test(page.body) && /<table/.test(page.body), 'the rest opens from the link');

  // The empty case: no candidate, no draft.
  let drafted = null;
  const gmail = { createDraft: async (x) => { drafted = x; return { id: 'd1' }; } };
  const empty = await D.buildDigest({ store, J, base, corrections: EXAMPLE_CORRECTIONS.filter((c) => c.code !== 'SPQ 7C'), counts: EXAMPLE_COUNTS });
  assert.strictEqual(empty.skip, true, 'no candidate: no review');
  const bare = { get: async () => null, setJSON: async () => undefined, list: async () => ({ blobs: [] }) };
  assert.ok((await D.draftDigest({ store: bare, J, gmail, base })).skipped && drafted === null, 'and no draft is made');

  // The rule link: opening records nothing; the button decides the whole rule; it can be changed; a decided rule is not offered again.
  const link = decodeURIComponent((d.html.match(/learn-decide\?t=([^"]+)"/) || [])[1]);
  const ruleKeys = () => [...mem.keys()].filter((k) => k.startsWith('learn/rule-decision/'));
  const get = await decide.handler({ httpMethod: 'GET', queryStringParameters: { t: link } });
  assert.ok(/Approve this rule/.test(get.body) && ruleKeys().length === 0, 'opening the link records nothing');
  const post = (decision, t = link) => decide.handler({ httpMethod: 'POST', body: new URLSearchParams({ t, decision }).toString() });
  await post('reject');
  assert.ok(/Current decision: <strong>Rejected/.test((await decide.handler({ httpMethod: 'GET', queryStringParameters: { t: link } })).body), 'the page shows the current decision');
  await post('approve');
  assert.strictEqual(JSON.parse(mem.get(ruleKeys()[0])).decision, 'approve', 'a decision can be changed');
  assert.strictEqual((await D.buildDigest({ store, J, base, corrections: EXAMPLE_CORRECTIONS, counts: EXAMPLE_COUNTS })).skip, true, 'a decided rule is not offered again');
  assert.ok(/expired/.test((await post('approve', `${link.split('.')[0]}.forged`)).body), 'a forged link records nothing');
  assert.ok(/expired/.test((await post('approve', await T.sign(store, { rule: 'x', ids: [], decision: 'approve', type: 'RULE' }, -1))).body), 'an expired link records nothing');

  // Only ever a draft to her test address.
  mem.clear();
  const live = { get: async (k) => (k === 'learn/correction/x' ? { deal: 'x', jobId: 'x', corrections: EXAMPLE_CORRECTIONS } : store.get(k)), setJSON: store.setJSON, list: async ({ prefix }) => (prefix === 'learn/correction/' ? { blobs: [{ key: 'learn/correction/x' }] } : { blobs: [] }) };
  const real = await D.draftDigest({ store: live, J, gmail, base });
  assert.ok(real.draftId && drafted.to === 'megan@meganbaptista.com', 'draft-only, to the test address');
  console.log('learn-digest: rules only from the same situation on 3+ deals, worded "When X, then Y" with the deal count; one-deal corrections and reading misses saved, never in the email; no candidate, no draft; scanner-safe, changeable rule decisions; draft-only');
})().catch((e) => { console.error('FAIL', e.stack); process.exit(1); });
