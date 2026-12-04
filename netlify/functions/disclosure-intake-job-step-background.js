// netlify/functions/disclosure-intake-job-step-background.js
//
// Runs ONE step of an intake job, saves it, and starts the next. See
// lib/intake-job.js for why the intake is a job and lib/intake-steps.js for what
// each step does.
//
// Invoked by the poller (a new job, or the watchdog re-starting a stuck one) and
// by itself (the next step). POST { jobId }. A background function, so every
// step gets its own 15 minutes.
//
// A failed step is NOT re-kicked here: the watchdog picks it up on its next pass
// (2 minutes), which is the back-off an overloaded API needs. A required step
// that runs out of attempts sends ONE alert naming the deal, the step and the
// error.

const J = require('./lib/intake-job');
const steps = require('./lib/intake-steps');
const rt = require('./lib/intake-runtime');
const { parseRequestBody } = require('./lib/parse-body');
const { canonicalAddress } = require('./lib/address');
const strips = require('./lib/page-strips');
const gmail = require('./lib/gmail');
const drive = require('./lib/drive');
const signature = require('./lib/signature');
const intake = require('./disclosure-intake-check-background');

exports.handler = async function (event) {
  const parsed = parseRequestBody(event);
  const jobId = parsed.ok && parsed.body && parsed.body.jobId;
  if (!jobId) { console.error('[intake-job] no jobId in the request'); return { statusCode: 400 }; }

  rt.connect(event);
  const store = rt.jobStore();
  let claim;
  try {
    claim = await J.claimNext(store, jobId, Date.now(), rt.verifyMs());
  } catch (err) {
    // A claim that cannot be saved (repeated stale reads) is not an error to
    // surface: nothing ran, and the watchdog tries again in 2 minutes.
    console.warn(`[intake-job] ${jobId}: could not claim a step (${err.message}); leaving it to the watchdog`);
    return { statusCode: 200 };
  }
  if (!claim) { console.log(`[intake-job] ${jobId}: nothing to run`); return { statusCode: 200 }; }

  const { job } = claim;
  const who = `${job.address || job.source.subject || jobId}`;
  if (claim.failed) {
    // Live: take the label off, so the watcher does not run it again and again;
    // putting the label back is how Megan re-runs it once the cause is fixed.
    let unlabelled = false;
    if (job.mode === 'live' && job.source.labelId) {
      // The whole conversation, as a finished audit does (lib/intake-steps removeLabel).
      try {
        if (job.source.threadId && gmail.modifyThread) await gmail.modifyThread(job.source.threadId, { remove: [job.source.labelId] });
        else await gmail.modifyMessage(job.source.messageId, { remove: [job.source.labelId] });
        unlabelled = true;
        // Recorded, so putting the label back is read as the deliberate re-run (poller jobIdToRun).
        await J.updateJob(store, jobId, (j) => { j.labelRemovedAt = Date.now(); }).catch(() => {});
      } catch (err) {
        console.warn(`[intake-job] ${jobId}: could not remove the label after the failure (${err.message})`);
      }
    }
    await rt.intakeAlert(`intake-failed:${jobId}`,
      `Disclosure intake FAILED for "${who}" at step "${claim.failed.name}" after ${J.MAX_ATTEMPTS} tries: `
      // A step that died (out of time or memory) leaves no error: say so, not a blank
      // (8808 Thrasher's package, 2026-10-29: "after 3 tries: .").
      + `${claim.failed.error || 'it ran out of time (about 15 minutes) without finishing, each try'}. The email from ${job.source.from} still needs a manual check.`
      + (unlabelled ? ` The "${rt.LABEL()}" label was taken off; once the cause is fixed, put it back on the email to run it again.` : ''));
    return { statusCode: 200 };
  }

  // THE PLAIN FACTS switch (2026-12-03): off unless meta/plain-facts says {"on":true}. Set on every step, so a reused container never carries another job's setting.
  const facts = await store.get('meta/plain-facts', { type: 'json', consistency: 'strong' }).catch(() => null);
  intake.core.setPlainFacts({ identify: Boolean(facts && (facts.on || facts.identify)), review: Boolean(facts && (facts.on || facts.review)) });
  intake.core.setReviewPasses(0);   // real runs: the ANSWER_REVIEW_PASSES setting, never a trial's
  const sharp = await store.get('meta/sharp-scans', { type: 'json', consistency: 'strong' }).catch(() => null);
  intake.core.setSharpScans(Boolean(sharp && sharp.on));

  const ctx = {
    store,
    job,
    step: claim.name,
    attempt: job.steps[claim.name].attempts,
    core: intake.core,
    strips,
    gmail,
    drive,
    signature,
    alert: rt.intakeAlert,
    stateStore: rt.blobs(intake.core.STATE_STORE),
    callbackUrl: intake.core.CALLBACK_URL_ENV,
    canonicalAddress,
    log: (m) => console.log(`[intake-job] ${jobId} ${claim.name}: ${m}`),
  };

  const t0 = Date.now();
  try {
    const apply = await steps.run(claim.name, ctx);
    await J.completeStep(store, jobId, claim.name, claim.token, apply);
    console.log(`[intake-job] ${jobId} ${claim.name}: done in ${Math.round((Date.now() - t0) / 1000)}s`);
  } catch (err) {
    console.error(`[intake-job] ${jobId} ${claim.name}: attempt ${ctx.attempt} failed after `
      + `${Math.round((Date.now() - t0) / 1000)}s: ${err.message}`);
    await J.failStep(store, jobId, claim.name, claim.token, err);
    return { statusCode: 200 };
  }

  try { await rt.kick(jobId); } catch (err) {
    console.warn(`[intake-job] ${jobId}: could not start the next step (${err.message}); the watchdog will`);
  }
  return { statusCode: 200 };
};
