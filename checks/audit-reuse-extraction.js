// checks/audit-reuse-extraction.js
//
// REGRESSION (2026-12-12): every audited contract was extracted twice, once for
// the review page (submit.js -> extract-background) and once more by the audit
// (audit-orchestrator-background). The audit now waits on the first extraction
// and falls back to its own only when that one fails, times out or is gone.
//
//   node checks/audit-reuse-extraction.js
//
// Drives lib/extraction-reuse.js with a fake store and a fake clock, and checks
// the wiring in submit.js / the orchestrator by reading their source.

const fs = require('fs');
const path = require('path');
const { obtainExtraction } = require('../netlify/functions/lib/extraction-reuse.js');

let failed = 0;
function ok(label, got, want) {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) { failed++; console.error(`FAIL  ${label}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`); }
  else console.log(`pass  ${label}`);
}

const FIELDS_A = { buyer_names: 'Buyer A', purchase_price: '1000000' };
const FIELDS_B = { buyer_names: 'Buyer B', purchase_price: '1000000' };

/**
 * A fake world. `script[id]` is a function of elapsed ms -> the job's record
 * (or null for no record). `startOwn` makes job B's own extraction appear
 * `ownTakesMs` later (or fail, if ownFails).
 */
function world({ a, ownTakesMs = 30000, ownFails = false, startThrows = false }) {
  let t = 0;
  let ownStartedAt = null;
  let starts = 0;
  const records = {
    A: a,
    B: (ms) => (ownStartedAt == null || ms - ownStartedAt < ownTakesMs ? { status: 'pending' }
      : ownFails ? { status: 'failed', error: 'own boom' } : { status: 'complete', result: FIELDS_B }),
  };
  // Same rules as the orchestrator's readExtractionResult.
  const read = async (_store, id) => {
    t += 1; // a read takes a moment, as a real one does
    const rec = records[id] ? records[id](t) : null;
    if (!rec) return { ready: false, missing: true };
    if (rec.status === 'failed') return { ready: true, failed: true, error: rec.error };
    if (rec.status !== 'complete') return { ready: false };
    return { ready: true, failed: false, fields: rec.result };
  };
  return {
    opts: (extractionJobId) => ({
      jobsStore: {},
      jobId: 'B',
      extractionJobId,
      read,
      now: () => t,
      sleep: async (ms) => { t += ms; },
      startOwn: async () => { starts++; if (startThrows) throw new Error('Failed to invoke extraction: down'); ownStartedAt = t; },
    }),
    starts: () => starts,
  };
}

(async () => {
  // 1. Job A completes: reused, no second extraction.
  {
    const w = world({ a: (ms) => (ms < 45000 ? { status: 'pending' } : { status: 'complete', result: FIELDS_A }) });
    const r = await obtainExtraction(w.opts('A'));
    ok('job A done: its fields are used', [r.source, r.fields], ['reused', FIELDS_A]);
    ok('job A done: NO second extraction is started', w.starts(), 0);
  }
  // 2. Job A fails: exactly one fallback.
  {
    const w = world({ a: (ms) => (ms < 20000 ? { status: 'pending' } : { status: 'failed', error: 'boom' }) });
    const r = await obtainExtraction(w.opts('A'));
    ok('job A failed: the audit runs its own, once', [r.source, w.starts(), r.fields], ['fallback', 1, FIELDS_B]);
    ok('job A failed: the reason is kept for the log', /failed: boom/.test(r.reason || ''), true);
  }
  // 3. Job A never finishes: one fallback after the wait.
  {
    const w = world({ a: () => ({ status: 'pending' }) });
    const r = await obtainExtraction(w.opts('A'));
    ok('job A stuck: one fallback after 4 minutes', [r.source, w.starts()], ['fallback', 1]);
    ok('job A stuck: the reason says it timed out', /not done within 240s/.test(r.reason || ''), true);
  }
  // 4. Job A lands just after the wait's last read: the one extra look catches
  //    it, so it is not paid for twice. (Polls land at 3001 ms steps; the 80th,
  //    the last inside the 4 minutes, reads at 240080; the extra look at 240081.)
  {
    const w = world({ a: (ms) => (ms < 240081 ? { status: 'pending' } : { status: 'complete', result: FIELDS_A }) });
    const r = await obtainExtraction(w.opts('A'));
    ok('job A done at the last second: reused, no fallback', [r.source, w.starts()], ['reused', 0]);
  }
  // 5. Job A has no record: fall back early, not after 4 minutes.
  {
    const w = world({ a: () => null });
    const o = w.opts('A');
    const r = await obtainExtraction(o);
    ok('job A has no record: one fallback', [r.source, w.starts()], ['fallback', 1]);
    ok('job A has no record: the fallback starts within 2 polls', o.now() <= 6000 + 30000 + 3000, true);
  }
  // 6. One missing read then a record (a slow write): keep waiting, reuse.
  {
    const w = world({ a: (ms) => (ms <= 3000 ? null : ms < 30000 ? { status: 'pending' } : { status: 'complete', result: FIELDS_A }) });
    const r = await obtainExtraction(w.opts('A'));
    ok('one missing read is not "gone": reused', [r.source, w.starts()], ['reused', 0]);
  }
  // 7. The audit-submit door (no extractionJobId): its own extraction, as before.
  {
    const w = world({ a: () => ({ status: 'complete', result: FIELDS_A }) });
    const r = await obtainExtraction(w.opts(null));
    ok('no extractionJobId: runs its own, never reads job A', [r.source, w.starts(), r.fields], ['own', 1, FIELDS_B]);
  }
  // 8. Fallback that also fails: the audit fails with the old messages.
  {
    const w = world({ a: () => ({ status: 'failed', error: 'boom' }), ownFails: true });
    let msg = '';
    try { await obtainExtraction(w.opts('A')); } catch (e) { msg = e.message; }
    ok('both fail: "Extraction failed: ..." as before', msg, 'Extraction failed: own boom');
  }
  {
    const w = world({ a: () => ({ status: 'failed', error: 'boom' }), ownTakesMs: 999999 });
    let msg = '';
    try { await obtainExtraction(w.opts('A')); } catch (e) { msg = e.message; }
    ok('fallback times out: the old timeout message', msg, 'Extraction did not complete within 4 minutes');
  }
  {
    const w = world({ a: () => ({ status: 'failed', error: 'boom' }), startThrows: true });
    let msg = '';
    try { await obtainExtraction(w.opts('A')); } catch (e) { msg = e.message; }
    ok('fallback cannot start: the old invoke message', msg, 'Failed to invoke extraction: down');
  }

  // 9. The wiring.
  const fnDir = path.join(__dirname, '..', 'netlify', 'functions');
  const submit = fs.readFileSync(path.join(fnDir, 'submit.js'), 'utf8');
  const orch = fs.readFileSync(path.join(fnDir, 'audit-orchestrator-background.js'), 'utf8');
  const auditSubmit = fs.readFileSync(path.join(fnDir, 'audit-submit.js'), 'utf8');
  ok('submit.js hands the audit its extraction job id', /extractionJobId:\s*jobId/.test(submit), true);
  ok('the orchestrator goes through obtainExtraction', /obtainExtraction\(\{[\s\S]*extractionJobId:\s*body\.extractionJobId/.test(orch), true);
  ok('the orchestrator no longer starts extract-background outside startOwn',
    (orch.match(/fetch\(extractUrl/g) || []).length === 1 && /startOwn:\s*async[\s\S]{0,200}fetch\(extractUrl/.test(orch), true);
  ok('the orchestrator tells "no record" from "pending"', /if \(!rec\) return \{ ready: false, missing: true \}/.test(orch), true);
  ok('audit-submit.js sends no extractionJobId (it has no first extraction)', /extractionJobId/.test(auditSubmit), false);

  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall audit-reuse-extraction checks pass');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
