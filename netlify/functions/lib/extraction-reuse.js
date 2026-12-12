// netlify/functions/lib/extraction-reuse.js
//
// THE AUDIT REUSES THE EXTRACTION THAT IS ALREADY RUNNING (2026-12-12).
//
// submit.js starts extract-background for the review page (job A) and then
// fans out audit-orchestrator-background (job B). The orchestrator used to start
// a SECOND extract-background on the same PDF, so every audited contract paid
// for extract-main + extract-targeted + extract-detect twice (13 pairs in the
// usage ledger on 2026-12-11). Now submit.js passes job A's id as
// `extractionJobId` and the orchestrator waits on job A's record instead.
//
// FALLBACK, so a bad first extraction never takes the audit down with it:
//   - job A failed                 -> start our own extraction, once
//   - job A not done after the wait -> look once more (a result landing at the
//                                      last second is not paid for twice), then
//                                      start our own
//   - job A's record is gone       -> (missing on two reads in a row) start our own
// With no extractionJobId (the audit-submit.js door has no first extraction) it
// starts its own at once, exactly as before.
//
// Plain logic over injected pieces, so checks/audit-reuse-extraction.js drives
// it with a fake store and a fake clock.

/**
 * @param {object} o
 * @param {object} o.jobsStore           the extraction-jobs store
 * @param {string} o.jobId               the audit's own job id (job B)
 * @param {string} [o.extractionJobId]   the review page's extraction (job A)
 * @param {Function} o.read              (store, id) -> { ready, failed?, error?, fields?, missing? }
 * @param {Function} o.startOwn          starts extract-background for jobId; throws if it cannot
 * @param {Function} o.sleep
 * @param {Function} [o.now]
 * @param {number} [o.maxWaitMs]
 * @param {number} [o.pollMs]
 * @param {Function} [o.log]
 * @returns {Promise<{ fields: object, source: 'reused'|'fallback'|'own', reason?: string }>}
 */
async function obtainExtraction(o) {
  const { jobsStore, jobId, extractionJobId, read, startOwn, sleep } = o;
  const now = o.now || Date.now;
  const maxWaitMs = o.maxWaitMs || 240000; // 4 min, as before
  const pollMs = o.pollMs || 3000;
  const log = o.log || (() => {});

  async function waitFor(id, { giveUpWhenMissing }) {
    const started = now();
    let missingInARow = 0;
    while (now() - started < maxWaitMs) {
      await sleep(pollMs);
      const r = await read(jobsStore, id);
      if (r.ready) return r;
      missingInARow = r.missing ? missingInARow + 1 : 0;
      if (giveUpWhenMissing && missingInARow >= 2) return { ready: false, missing: true };
    }
    return { ready: false, timedOut: true };
  }

  let reason = '';
  if (extractionJobId) {
    let r = await waitFor(extractionJobId, { giveUpWhenMissing: true });
    if (r.timedOut) {
      const late = await read(jobsStore, extractionJobId);
      if (late.ready) r = late;
    }
    if (r.ready && !r.failed) {
      log(`reused extraction ${extractionJobId}`);
      return { fields: r.fields, source: 'reused' };
    }
    reason = r.ready ? `extraction ${extractionJobId} failed: ${r.error}`
      : r.missing ? `extraction ${extractionJobId} has no record`
        : `extraction ${extractionJobId} not done within ${Math.round(maxWaitMs / 1000)}s`;
    log(`${reason}; running the audit's own extraction`);
  }

  await startOwn();
  const own = await waitFor(jobId, { giveUpWhenMissing: false });
  if (!own.ready) throw new Error('Extraction did not complete within 4 minutes');
  if (own.failed) throw new Error('Extraction failed: ' + own.error);
  return { fields: own.fields, source: extractionJobId ? 'fallback' : 'own', ...(reason ? { reason } : {}) };
}

module.exports = { obtainExtraction };
