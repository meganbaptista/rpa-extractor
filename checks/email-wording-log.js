// checks/email-wording-log.js
//
// WHICH DISCLOSURE DRAFTS CAME OUT IN THE BACKUP WORDING, AND WHY (Megan,
// 2026-12-11: 12 of 15 drafts had, and nothing said so but the red box).
// Read-only: every draft's outcome from the saved jobs, newest last.
//   netlify dev:exec -- node checks/email-wording-log.js [days, default 14]

const { getStore } = require('@netlify/blobs');
const J = require('../netlify/functions/lib/intake-job');

const days = Number(process.argv[2]) || 14;
(async () => {
  const store = getStore({ name: J.STORE_NAME, siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_BLOBS_TOKEN });
  const { blobs } = await store.list({ prefix: 'job/' });
  const rows = [];
  for (let i = 0; i < blobs.length; i += 15) {
    await Promise.all(blobs.slice(i, i + 15).map(async (b) => {
      const job = await store.get(b.key, { type: 'json' });
      if (!job || job.createdAt < Date.now() - days * 864e5) return;
      const payload = await J.getOut(store, job.id || b.key.slice(4), 'payload');
      const rec = payload && payload.email_record;
      if (rec) rows.push({ at: job.createdAt, address: job.address, rec });
    }));
  }
  rows.sort((a, b) => a.at - b.at);
  for (const { at, address, rec } of rows) {
    const tries = rec.rejected || [];
    const when = new Date(at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'short', timeStyle: 'short' });
    console.log(`${rec.written ? 'ok     ' : 'BACKUP '} ${when}  ${address}`);
    if (!rec.written && !rec.rejected) console.log('           (from before reasons were saved)');
    tries.forEach((why, n) => console.log(`           try ${n + 1}: ${why}`));
  }
  console.log(`\n${rows.filter((r) => !r.rec.written).length} of ${rows.length} draft(s) in the last ${days} days used the backup wording.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
