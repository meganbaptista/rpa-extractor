// tests/export-learned.js
//
// THE WEEKLY REVIEW'S DECISIONS, INTO THE REPO (Megan, 2026-12-02/03).
//   netlify dev:exec -- npm run export:learned
//
// For every decision not yet exported:
//   - REJECT on a deleted question ("Edelyn was wrong, keep asking"): a
//     regression test that locks the question in the email, built from the
//     deal's stored review in the same no-AI, no-network, no-client-email style
//     as the other tests (tests/deals/learned-<deal>-<code>.json);
//   - REJECT on an added item ("leave it as it is"): a test that keeps it out;
//   - APPROVE: recorded; the learned rule itself is Part 4 (learned-rules.json).
// A correction from a record rebuilt from a stored run is never exported.
// Writes files for Megan to commit and push; deploys nothing.

const fs = require('fs');
const path = require('path');
const { getStore } = require('@netlify/blobs');
const J = require('../netlify/functions/lib/intake-job');

const scrub = (x) => JSON.parse(JSON.stringify(x).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'removed@example.com'));
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

(async () => {
  const store = getStore({ name: J.STORE_NAME, siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_BLOBS_TOKEN });
  const decisions = [];
  for (const b of (await store.list({ prefix: 'learn/decision/' })).blobs) {
    const d = await store.get(b.key, { type: 'json', consistency: 'strong' });
    if (d && !d.exported) decisions.push(d);
  }
  if (!decisions.length) { console.log('No new decisions to export.'); return; }
  const byId = new Map();
  for (const b of (await store.list({ prefix: 'learn/correction/' })).blobs) {
    const rec = await store.get(b.key, { type: 'json', consistency: 'strong' });
    for (const c of (rec && rec.corrections) || []) byId.set(c.id, { ...c, deal: c.deal || rec.deal, jobId: c.jobId || rec.jobId });
  }
  for (const d of decisions) {
    const c = byId.get(d.id);
    if (!c) { console.log(`skip ${d.id}: its correction is gone`); continue; }
    if (c.backfilled) { console.log(`skip ${c.deal} ${c.code}: rebuilt from a stored run, never exported`); continue; }
    // A decision she changed: the file written for the old one goes (she commits the removal).
    if (d.previous && d.previous.file && fs.existsSync(path.join(__dirname, 'deals', d.previous.file))) {
      fs.unlinkSync(path.join(__dirname, 'deals', d.previous.file));
      console.log(`removed tests/deals/${d.previous.file}: the decision was changed to ${d.decision}`);
    }
    if (d.decision === 'approve') { console.log(`approved: ${c.deal} ${c.type} ${c.code} (the rule is Part 4, learned-rules.json)`); continue; }
    // A reject: lock today's handling in with a test from the deal's stored review.
    const job = await store.get(`job/${c.jobId}`, { type: 'json' });
    const plan = (await J.getOut(store, c.jobId, 'plan')) || [];
    const outs = {};
    for (let i = 0; i < plan.length; i++) {
      for (const k of [`identify:${i}`, `review:${i}`]) { const v = await J.getOut(store, c.jobId, k); if (v) { delete v.pageTexts; outs[k] = v; } }
    }
    const payload = (await J.getOut(store, c.jobId, 'payload')) || {};
    const ref = c.code.replace(/^FORM:/, '');
    const keep = c.type === 'DELETED';
    const test = scrub({
      deal: `${c.deal} (${ref}, rejected ${d.at.slice(0, 10)})`,
      rule: keep
        ? `Megan rejected removing ${ref} on ${d.at.slice(0, 10)} ("Edelyn was wrong, keep asking"): the question stays in the email`
        : `Megan rejected adding ${ref} on ${d.at.slice(0, 10)} ("leave it as it is"): it stays out of the email`,
      date: new Date(job.createdAt).toISOString().slice(0, 10),
      source: `stored job ${c.jobId} (learned correction ${c.id})`,
      address: payload.property_address || job.address || '',
      senderName: '',
      auditList: 'TDS\nSPQ\nAVID',
      reconciled: { overall: payload.overall_status || 'outstanding', present: [], still_needed: String(payload.still_needed_lines || '').split('\n').filter(Boolean), verify: [], not_applicable: [], summary: '' },
      stored: { docs: (job.docs || []).map((x) => ({ n: x.n, name: x.name })), plan, outs },
      expect: keep ? { email: [ref] } : { notInEmail: [ref] },
    });
    const file = path.join(__dirname, 'deals', `learned-${slug(c.deal.split(',')[0])}-${slug(ref)}.json`);
    fs.writeFileSync(file, `${JSON.stringify(test, null, 1)}\n`);
    await store.setJSON(`learn/decision/${d.id}`, { ...d, exported: true, exportedAt: new Date().toISOString(), file: path.basename(file) });
    console.log(`test written: tests/deals/${path.basename(file)}`);
  }
  console.log('\nNext: npm run test:audit, then commit and push the new files.');
})().catch((e) => { console.error(e.message); process.exit(1); });
