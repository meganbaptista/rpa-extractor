// netlify/functions/learn-compare-run-background.js
//
// PART 2, ON DEMAND, FOR ONE JOB (Megan, 2026-12-02: "run them on the 100 Example Ave
// and a past deal deals (stored drafts only, no email sent)").
//
//   POST /.netlify/functions/learn-compare-run-background  { "job": "<jobId>", "nonce": "<the job's nonce>" }
//
// Uses the job's saved draft record, or builds one from its stored payload for a
// job from before records were kept, reads the reply sent in that thread, and
// saves the comparison under learn/correction/<jobId> (and learn/run/<jobId>
// for reading back). Locked by the job's own nonce. Reads Gmail; sends nothing.

const rt = require('./lib/intake-runtime');
const J = require('./lib/intake-job');
const gmail = require('./lib/gmail');
const { compareOne, recordFromPayload } = require('./lib/learn-compare');

exports.handler = async (event) => {
  let body = {};
  try { body = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : {}; } catch { body = {}; }
  const q = { ...(event.queryStringParameters || {}), ...body };
  const jobId = String(q.job || '').trim();
  const nonce = String(q.nonce || '').trim();
  rt.connect(event);
  const store = rt.jobStore();
  const job = jobId ? await store.get(`job/${jobId}`, { type: 'json', consistency: 'strong' }).catch(() => null) : null;
  if (!job || !nonce || job.nonce !== nonce) return { statusCode: 403 };
  const save = (result) => store.setJSON(`learn/run/${jobId}`, { at: Date.now(), ...result }).catch(() => undefined);
  try {
    let record = await store.get(`learn/draft/${jobId}`, { type: 'json', consistency: 'strong' }).catch(() => null);
    // A record built from a stored run is rebuilt each time (the parsing improves; a live draft's record is kept as made).
    if (!record || record.backfilled) {
      const payload = await J.getOut(store, jobId, 'payload');
      if (!payload) { await save({ status: 'no stored payload' }); return { statusCode: 202 }; }
      record = recordFromPayload(job, payload);
      record.backfilled = true;
      await store.setJSON(`learn/draft/${jobId}`, record);
    }
    const r = await compareOne({ store, gmail, record });
    await save({ deal: record.address, writer: record.writer, backfilled: !!record.backfilled, ...r });
  } catch (err) {
    await save({ status: 'failed', error: err.message });
  }
  return { statusCode: 202 };
};
