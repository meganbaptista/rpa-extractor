// tests/snapshot-job.js
//
// A STORED JOB BECOMES A TEST CASE (Megan, 2026-12-02: "When Edelyn corrects a
// draft, the correction becomes a new test").
//
//   netlify dev:exec -- node tests/snapshot-job.js <jobId> <file-name> "<deal>" "<rule>"
//
// Copies the job's stored review (the plan, each batch's identify and review)
// and the reconcile answer it ended with into tests/deals/<file-name>.json,
// with every email address removed. Then fill in "expect" from the correction:
// what the email must say, must NOT say, and what needs a human glance.
// Read-only: the job store is never written.

const fs = require('fs');
const path = require('path');
const { getStore } = require('@netlify/blobs');
const J = require('../netlify/functions/lib/intake-job');

// --test: take the review and payload a test run wrote (test/out/...), e.g. after email-triage-test with review=1.
const fromTest = process.argv.includes('--test');
const [jobId, fileName, deal, rule] = process.argv.slice(2).filter((a) => a !== '--test');
if (!jobId || !fileName) {
  console.log('usage: netlify dev:exec -- node tests/snapshot-job.js <jobId> <file-name> "<deal>" "<rule>"');
  process.exit(1);
}

const scrub = (x) => JSON.parse(JSON.stringify(x).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'removed@example.com'));
const lines = (s) => String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);

(async () => {
  const store = getStore({ name: J.STORE_NAME, siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_BLOBS_TOKEN });
  const job = await store.get(`job/${jobId}`, { type: 'json' });
  if (!job) throw new Error(`no job ${jobId}`);
  const testKey = (k) => fromTest && /^(review:\d+|payload)$/.test(k);
  const get = (k) => (testKey(k) ? store.get(`test/out/${jobId}/${k.replace(/:/g, '-')}`, { type: 'json', consistency: 'strong' }) : J.getOut(store, jobId, k));
  const plan = (await get('plan')) || [];
  const outs = {};
  for (let i = 0; i < plan.length; i++) {
    for (const k of [`identify:${i}`, `review:${i}`]) {
      const v = await get(k);
      if (v) {
        delete v.pageTexts;
        outs[k] = v;
      }
    }
  }
  const payload = (await get('payload')) || {};
  const out = scrub({
    deal: deal || job.address || jobId,
    rule: rule || '',
    date: new Date(job.createdAt || Date.now()).toISOString().slice(0, 10),
    source: `stored job ${jobId}${fromTest ? ' (review from a test run with the current prompt)' : ''}`,
    address: payload.property_address || job.address || '',
    senderName: '',
    auditList: 'TDS\nSPQ\nAVID',
    // What the deal still needed when it ran, so the email's "Still need" matches.
    reconciled: { overall: payload.overall_status || 'outstanding', present: [], still_needed: lines(payload.still_needed_lines), verify: [], not_applicable: [], summary: '' },
    stored: { docs: (job.docs || []).map((d) => ({ n: d.n, name: d.name })), plan, outs },
    expect: { email: [], notInEmail: [], glance: [] },
  });
  const file = path.join(__dirname, 'deals', `${fileName.replace(/\.json$/, '')}.json`);
  fs.writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), file)} (${Object.keys(outs).length} stored outputs). Fill in "expect" next.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
