// netlify/functions/email-triage-test-background.js
//
// A TEST DRAFT OF THE NEW EMAIL (lib/email-triage), from a past delivery's
// stored audit, written by the live writer (Megan, 2026-12-02: "show me ... a
// test draft before you finish"; "use megan@meganbaptista.com for all test
// drafts").
//
//   POST or GET /.netlify/functions/email-triage-test-background?job=<jobId>&nonce=<the job's nonce>
//
// Re-runs only the job's FINISH step, as a trial: nothing is sent, the real
// job's records are untouched (its finish outputs are written under test/ keys
// instead), no callback, no label, no Keeva post. The one draft it makes is
// addressed ONLY to TEST_RECIPIENT, subject "[TEST]". Locked by the job's own
// nonce, which only the job's stored record holds.

const rt = require('./lib/intake-runtime');
const J = require('./lib/intake-job');
const steps = require('./lib/intake-steps');
const gmail = require('./lib/gmail');
const signature = require('./lib/signature');
const strips = require('./lib/page-strips');
const { canonicalAddress } = require('./lib/address');
const intake = require('./disclosure-intake-check-background');

const TEST_RECIPIENT = 'megan@meganbaptista.com';

/**
 * The job's store, with its finish outputs (effects, payload) redirected to
 * test/ keys. With `freshReview`, the review outputs too: a new review is
 * written under test/ and read back from there, the real one never touched.
 */
function testStore(store, freshReview = false, withIdentify = false) {
  // identify too only with the plain facts (it is re-run then); otherwise the job's own identify is read.
  const outKey = freshReview ? (withIdentify ? /^out\/[^/]+\/(finish-effects|payload|review[:-]\d+|identify[:-]\d+)$/ : /^out\/[^/]+\/(finish-effects|payload|review[:-]\d+)$/) : /^out\/[^/]+\/(finish-effects|payload)$/;
  const redirect = (key) => (outKey.test(key) ? `test/${key}` : key);
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'get') return (key, opts) => target.get(redirect(key), opts);
      if (prop === 'setJSON') return (key, value) => {
        const k = redirect(key);
        if (!k.startsWith('test/') && /^out\//.test(key)) throw new Error(`test run refused to write the real job's ${key}`);
        return target.setJSON(k, value);
      };
      if (prop === 'set' || prop === 'delete') return () => { throw new Error('test run never changes the real job'); };
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** Gmail, but every draft goes only to the test address and nothing is labelled. */
const testGmail = {
  ...gmail,
  createDraft: (d) => gmail.createDraft({ ...d, to: TEST_RECIPIENT, subject: `[TEST] ${String(d.subject || '').replace(/^\[TRIAL\]\s*/, '')}`, threadId: '', inReplyTo: '' }),
  createDraftRaw: () => { throw new Error('test run only makes one plain draft'); },
  labelId: async () => null,
  modifyMessage: async () => undefined,
};

exports.handler = async (event) => {
  // The job and its nonce from the address or the request body, whichever came.
  let body = {};
  try { body = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : {}; } catch { body = {}; }
  const q = { ...(event.queryStringParameters || {}), ...body };
  const jobId = String(q.job || '').trim();
  const nonce = String(q.nonce || '').trim();
  rt.connect(event);
  const store = rt.jobStore();
  // PROGRESS KEPT IN BLOBS (the function log shows background functions blank): test/progress/<job>.
  const trail = [];
  const mark = async (m) => {
    trail.push(`${new Date().toISOString()} ${m}`);
    console.log(`[email-triage-test] ${m}`);
    await store.setJSON(`test/progress/${jobId || 'none'}`, trail).catch(() => undefined);
  };
  await mark(`started (job ${jobId || 'none'}, nonce ${nonce ? 'given' : 'missing'})`);
  require('./lib/usage-log').resetRunCost();
  let job = null;
  try {
    job = jobId ? await store.get(`job/${jobId}`, { type: 'json', consistency: 'strong' }) : null;
  } catch (err) {
    await mark(`could not read the job: ${err.message}`);
  }
  if (!job || !nonce || job.nonce !== nonce) {
    await mark(`refused: ${job ? 'wrong nonce' : 'no such job'}`);
    return { statusCode: 403 };
  }
  // review=1: the AI review runs again first (the current prompt, e.g. addenda read by meaning, 2026-12-02).
  // facts=1 (2026-12-03): with the plain facts on (identify re-run for its pages, review facts), for this trial only.
  const plainFacts = String(q.facts || '') === '1' || String(q.facts || '') === 'identify';
  const freshReview = String(q.review || '') === '1' || plainFacts;
  intake.core.setPlainFacts({ identify: plainFacts, review: String(q.facts || '') === '1' });
  // passes=3 (2026-12-03): a third review read for this trial only.
  intake.core.setReviewPasses(Number(q.passes) || 0);
  // sharp=1 (2026-12-03): scanned pages sent as sharper top and bottom halves, for this trial only.
  intake.core.setSharpScans(String(q.sharp || '') === '1');
  await mark(`job found, re-running ${freshReview ? 'the review and ' : ''}finish as a trial`);
  // A clean slate each time: the previous test's effects go, so a new draft is made.
  await store.delete(`test/out/${jobId}/finish-effects`).catch(() => undefined);
  const ctx = {
    store: testStore(store, freshReview, plainFacts),
    // createdAt = now, so the trial box's "finished in about N min" times this test, not the original job (it read 89 min, 2026-12-02).
    job: { ...job, mode: 'shadow', createdAt: Date.now() },
    step: 'finish',
    attempt: 1,
    core: intake.core,
    strips,
    gmail: testGmail,
    signature,
    alert: async (key, text) => console.log(`[email-triage-test] (alert not sent) ${key}: ${String(text).slice(0, 200)}`),
    // Read only: a trial never updates the deal's received forms.
    stateStore: (() => { const s = rt.blobs(intake.core.STATE_STORE); return { get: (k, o) => s.get(k, o), setJSON: async () => undefined }; })(),
    callbackUrl: '',
    canonicalAddress,
    log: (m) => console.log(`[email-triage-test] ${jobId}: ${m}`),
  };
  try {
    if (freshReview) {
      const plan = (await J.getOut(store, jobId, 'plan')) || [];
      for (let i = 0; i < plan.length; i++) {
        if (plainFacts) {
          await mark(`identifying batch ${i + 1} of ${plan.length} (plain facts)`);
          await steps.run(`identify:${i}`, { ...ctx, step: `identify:${i}` });
        }
        await mark(`reviewing batch ${i + 1} of ${plan.length}`);
        await steps.run(`review:${i}`, { ...ctx, step: `review:${i}` });
      }
      await mark('review done');
    }
    await steps.run('finish', ctx);
    const c = require('./lib/usage-log').runCost();
    await mark(`cost: $${c.usd.toFixed(2)} over ${c.calls} AI call(s), ${c.input} input and ${c.output} output tokens`);
    await mark(`done: test draft made for ${TEST_RECIPIENT}`);
  } catch (err) {
    await mark(`FAILED: ${err && err.stack ? err.stack.split('\n').slice(0, 5).join(' | ') : err}`);
  }
  return { statusCode: 202 };
};
