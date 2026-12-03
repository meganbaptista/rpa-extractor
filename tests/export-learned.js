// tests/export-learned.js
//
// WHAT WAS LEARNED, INTO THE REPO (Megan, 2026-12-02/03).
//   netlify dev:exec -- npm run export:learned
//
// 1. Every ONE-DEAL correction (a decision, from a draft saved live) becomes a
//    test pinned to THAT deal's stored facts: its own stored review, run with no
//    AI and no network, expecting what was actually sent (a removed question
//    out of the email, an added one in it). It is marked "pending": while
//    Keeva does not yet do it, `npm run test:audit` lists it as a GAP (not a
//    failure); once Keeva does, it is an ordinary PASS and guards the deal.
//    It never becomes a rule (Megan: one deal "would overgeneralize").
// 2. A reading miss (Keeva did not read something that was there) gets no test:
//    a stored review cannot show it; it stays in the saved weekly record.
// 3. An APPROVED rule (the same situation on 3+ deals) is listed for Part 4
//    (learned-rules.json); a REJECTED one is recorded and not offered again.
// Rebuilt-from-stored-run corrections are never exported. Writes files for
// Megan to commit and push; deploys nothing.

const fs = require('fs');
const path = require('path');
const { getStore } = require('@netlify/blobs');
const J = require('../netlify/functions/lib/intake-job');

const scrub = (x) => JSON.parse(JSON.stringify(x).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'removed@example.com'));
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const DIR = path.join(__dirname, 'deals');

async function pinnedTest(store, c) {
  const job = await store.get(`job/${c.jobId}`, { type: 'json' });
  const plan = (await J.getOut(store, c.jobId, 'plan')) || [];
  const outs = {};
  for (let i = 0; i < plan.length; i++) {
    for (const k of [`identify:${i}`, `review:${i}`]) { const v = await J.getOut(store, c.jobId, k); if (v) { delete v.pageTexts; outs[k] = v; } }
  }
  const payload = (await J.getOut(store, c.jobId, 'payload')) || {};
  const ref = c.code.replace(/^FORM:/, '');
  return scrub({
    deal: `${c.deal} (pinned: ${ref})`,
    rule: c.type === 'DELETED'
      ? `What was sent on this deal: ${ref} was removed before sending. Pinned to this deal only; never a rule.`
      : `What was sent on this deal: ${ref} was added before sending. Pinned to this deal only; never a rule.`,
    pending: true,
    date: new Date(job.createdAt).toISOString().slice(0, 10),
    source: `stored job ${c.jobId} (learned correction ${c.id})`,
    address: payload.property_address || job.address || '',
    senderName: '',
    auditList: 'TDS\nSPQ\nAVID',
    reconciled: { overall: payload.overall_status || 'outstanding', present: [], still_needed: String(payload.still_needed_lines || '').split('\n').filter(Boolean), verify: [], not_applicable: [], summary: '' },
    stored: { docs: (job.docs || []).map((x) => ({ n: x.n, name: x.name })), plan, outs },
    expect: c.type === 'DELETED' ? { notInEmail: [ref] } : { email: [ref] },
  });
}

(async () => {
  const store = getStore({ name: J.STORE_NAME, siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_BLOBS_TOKEN });
  let wrote = 0;
  for (const b of (await store.list({ prefix: 'learn/correction/' })).blobs) {
    const rec = await store.get(b.key, { type: 'json', consistency: 'strong' });
    for (const c0 of (rec && rec.corrections) || []) {
      const c = { ...c0, deal: c0.deal || rec.deal, jobId: c0.jobId || rec.jobId };
      if (c.backfilled || c.kind !== 'decision' || c.code === 'unmatched' || c.pinned) continue;
      const file = path.join(DIR, `pinned-${slug(String(c.deal).split(',')[0])}-${slug(c.code.replace(/^FORM:/, ''))}.json`);
      if (fs.existsSync(file)) continue;
      fs.writeFileSync(file, `${JSON.stringify(await pinnedTest(store, c), null, 1)}\n`);
      wrote++;
      console.log(`pinned test written: tests/deals/${path.basename(file)}`);
    }
  }
  for (const b of (await store.list({ prefix: 'learn/rule-decision/' })).blobs) {
    const d = await store.get(b.key, { type: 'json', consistency: 'strong' });
    if (!d || d.exported) continue;
    console.log(d.decision === 'approve' ? `APPROVED rule (Part 4, learned-rules.json): ${d.sentence}` : `rejected rule, not offered again: ${d.sentence}`);
  }
  console.log(wrote ? '\nNext: npm run test:audit, then commit and push the new files.' : 'No new pinned tests.');
})().catch((e) => { console.error(e.message); process.exit(1); });
