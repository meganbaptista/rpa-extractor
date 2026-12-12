// checks/intake-claim-guard.js
//
// REGRESSION (2026-12-12): every disclosure-intake / disclosure-strips call was
// billed in pairs, seconds apart. The live intake job runs in "function" mode,
// where lib/intake-runtime.js skipped the write-then-read-back pause (verifyMs 0)
// on the belief that conditional writes hold there. They don't (the poller's
// probe, meta/conditions, said conditionsHeld:false), so two overlapping kicks
// both claimed one step and the job ran twice to the end.
//
//   node checks/intake-claim-guard.js
//
// Proves, with the RUNTIME's own pause (not one passed in by hand):
//   1. function mode still pauses to read back (verifyMs > 0);
//   2. two kicks racing on one step: ONE goes ahead;
//   3. two polls racing on one email: ONE job.

// Short pause so the check is fast; the point is that it is not 0.
process.env.INTAKE_JOB_VERIFY_MS = '25';
const J = require('../netlify/functions/lib/intake-job.js');
const rt = require('../netlify/functions/lib/intake-runtime.js');
const { memoryStore } = require('./lib/memory-store.js');

let failed = 0;
function ok(label, got, want) {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) { failed++; console.error(`FAIL  ${label}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`); }
  else console.log(`pass  ${label}`);
}

(async () => {
  // A Lambda event the way Netlify sends it to a background function (fake values).
  const event = {
    blobs: Buffer.from(JSON.stringify({ url: 'https://blobs.example.invalid', token: 'test' })).toString('base64'),
    headers: { 'x-nf-site-id': 'site-test', 'x-nf-deploy-id': 'deploy-test' },
  };
  ok('the step function connects in function mode, as live does', rt.connect(event), 'function');
  ok('function mode still pauses to read back a claim', rt.verifyMs() > 0, true);
  rt.connect({});
  ok('token mode pauses too', rt.verifyMs() > 0, true);
  rt.connect(event);

  const T0 = Date.UTC(2026, 11, 11, 16, 29);
  const src = { messageId: 'dup1', threadId: 't1', from: 'tc@listing.com', subject: 'Seller Disclosures' };
  for (let round = 1; round <= 10; round++) {
    // The live store: conditional writes accepted and IGNORED (meta/conditions).
    const live = memoryStore({ ignoreConditions: true });
    const made = await Promise.all([
      J.createJob(live, J.newJob({ id: 'j_dup1', mode: 'live', source: src, now: T0 }), rt.verifyMs()),
      J.createJob(live, J.newJob({ id: 'j_dup1', mode: 'live', source: src, now: T0 }), rt.verifyMs()),
    ]);
    ok(`round ${round}: two polls on one email make ONE job`, made.filter(Boolean).length, 1);
    const claims = await Promise.all([
      J.claimNext(live, 'j_dup1', T0, rt.verifyMs()),
      J.claimNext(live, 'j_dup1', T0, rt.verifyMs()),
    ]);
    ok(`round ${round}: two kicks on one step, ONE runs it`, claims.filter((c) => c && c.token).length, 1);
  }

  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall intake claim-guard checks pass');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
