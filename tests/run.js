// tests/run.js
//
// THE AUDIT'S REGRESSION TESTS (Megan, 2026-12-02: "Every dated rule in the
// code came from a real deal and a correction from me or Edelyn ... From now
// on, no change to the audit counts as done until all of them pass").
//
//   npm run test:audit            every deal in tests/deals/
//   npm run test:audit -- easton  only the deals whose file name contains "easton"
//
// Each tests/deals/<deal>.json holds one deal's REVIEW (a stored one from the
// job store, or a fixture built from the rule's own description) and what the
// email must say, must NOT say, and what goes to "Needs a human glance". The
// runner feeds that review through the SAME code live runs after the review
// (lib/intake-steps mergeStoredBatches, then reconcileAndCallback), with:
//   - no AI: the email is written in its plain mode, the reconcile answer is
//     the stored one;
//   - no network: fetch throws, so nothing is sent, read or drafted;
//   - no keys: the AI key and sheet links are removed before loading.
// So a test can only pass or fail on the rules themselves.

for (const k of ['ANTHROPIC_API_KEY', 'AUDIT_LIST_CSV_URL', 'FORM_VERSIONS_CSV_URL', 'DISCLOSURE_INTAKE_CALLBACK_URL',
  'NETLIFY_BLOBS_TOKEN', 'GOOGLE_SA_JSON', 'PS_API_KEY']) delete process.env[k];
global.fetch = async (url) => { throw new Error(`network is off in tests (tried ${String(url).slice(0, 60)})`); };

const fs = require('fs');
const path = require('path');

const quiet = !process.argv.includes('--verbose');
const stackOn = process.argv.includes('--stack');
const realLog = console.log;
const realWarn = console.warn;
const realErr = console.error;
const hush = () => { if (quiet) { console.log = () => {}; console.warn = () => {}; console.error = () => {}; } };
const speak = () => { console.log = realLog; console.warn = realWarn; console.error = realErr; };

hush();
const intake = require('../netlify/functions/disclosure-intake-check-background');
const steps = require('../netlify/functions/lib/intake-steps');
speak();
const core = intake.core;

const DIR = path.join(__dirname, 'deals');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--')).map((a) => a.toLowerCase());
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json') && (!only.length || only.some((o) => f.toLowerCase().includes(o)))).sort();

/** The email body only (the summary box above it is not sent). */
function emailBody(payload) {
  const text = String(payload.chase_email_body || '');
  const cut = text.lastIndexOf('delete through here');
  return cut >= 0 ? text.slice(text.indexOf('\n', cut) + 1) : text;
}

/** A fixture written by hand ("forms" + "flags") becomes one stored batch. */
function storedFrom(t) {
  if (t.stored) return t.stored;
  return {
    docs: [{ n: 0, name: t.fileName || 'disclosures.pdf' }],
    plan: [[{ n: 0 }]],
    outs: {
      'identify:0': { propertyAddress: t.address, forms: t.forms || [], dropped: [] },
      'review:0': { responseFlags: t.flags || [], keyAnswers: t.keyAnswers || {}, dropped: [] },
    },
  };
}

async function runOne(file) {
  const t = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
  const stored = storedFrom(t);
  const now = Date.parse(t.date || '2026-12-02') + 12 * 3600 * 1000;
  hush();
  let payload = null;
  let err = null;
  // WHICH COMPLIANCE LIST (2026-12-14): a test that gives keevaList and/or
  // sheetList passes no list in, so the live choice between them is exercised.
  const picksList = t.keevaList !== undefined || t.sheetList !== undefined;
  let usedList = '';
  try {
    const clone = (x) => JSON.parse(JSON.stringify(x));
    const { merged } = await steps.mergeStoredBatches({
      core, docs: stored.docs, lite: stored.plan, getOut: async (k) => (stored.outs[k] ? clone(stored.outs[k]) : null), now,
      sellersFor: async () => t.sellerNames || [],
    });
    const received = core.mergeForms(t.priorReceived || [], merged.forms);
    await core.reconcileAndCallback(
      t.address, received, picksList ? '' : (t.auditList || 'TDS\nSPQ\nAVID'), '', merged.responseFlags, merged.keyAnswers, '',
      merged.dropped, merged.reviewIncomplete, t.senderName || '',
      {
        skipClaim: true,
        plainLines: true,
        now,
        sellerNames: t.sellerNames || [],
        reconciled: t.reconciled || { overall: 'complete', present: [], still_needed: [], verify: [], not_applicable: [], summary: '' },
        dealContext: t.dealContext || { yearBuilt: null, hasHoa: null, highFireHazard: null },
        formVersions: t.formVersions || [],
        deliver: async (p) => { payload = p; },
        ...(picksList ? {
          auditListFallback: async () => (t.keevaList === undefined || t.keevaList === null ? null : { list: t.keevaList, keevaOnly: false }),
          fetchSheetList: async () => t.sheetList || '',
          onAuditList: (text) => { usedList = text; },
        } : {}),
      },
    );
  } catch (e) {
    err = e;
  }
  speak();
  const fails = [];
  if (err) fails.push(`crashed: ${stackOn ? err.stack : err.message}`);
  if (!err && !payload) fails.push('no email was produced');
  if (payload) {
    const body = emailBody(payload).toLowerCase();
    const glance = String(payload.needs_glance_lines || '').toLowerCase();
    const held = String(payload.held_back_lines || '').toLowerCase();
    const e = t.expect || {};
    for (const s of e.email || []) if (!body.includes(s.toLowerCase())) fails.push(`email should say "${s}"`);
    for (const s of e.notInEmail || []) if (body.includes(s.toLowerCase())) fails.push(`email must NOT say "${s}"`);
    for (const s of e.glance || []) if (!glance.includes(s.toLowerCase())) fails.push(`"Needs a human glance" should list "${s}"`);
    for (const s of e.notInGlance || []) if (glance.includes(s.toLowerCase())) fails.push(`"Needs a human glance" must NOT list "${s}"`);
    const listLines = usedList.split('\n').map((l) => l.trim().toLowerCase());
    for (const s of e.list || []) if (!listLines.includes(s.toLowerCase())) fails.push(`the compliance list used should have the line "${s}"`);
    for (const s of e.notInList || []) if (listLines.includes(s.toLowerCase())) fails.push(`the compliance list used must NOT have the line "${s}"`);
    for (const s of e.held || []) if (!held.includes(s.toLowerCase())) fails.push(`"Held back" should list "${s}"`);
    // Approved rules (2026-12-02): auto-resolved items are recorded, never shown; "shown" = in the email OR the glance list.
    const auto = String(payload.auto_resolved_lines || '').toLowerCase();
    for (const s of e.auto || []) if (!auto.includes(s.toLowerCase())) fails.push(`"auto-resolved" should record "${s}"`);
    for (const s of e.auto || []) if (glance.includes(s.toLowerCase()) || held.includes(s.toLowerCase())) fails.push(`"${s}" is auto-resolved, so it must NOT be in the red box`);
    for (const s of e.shown || []) if (!body.includes(s.toLowerCase()) && !glance.includes(s.toLowerCase())) fails.push(`"${s}" must be shown (in the email or Needs a human glance), not auto-resolved`);
    // Forms set aside as a previous sale's (2026-12-16): recorded AND in the red box of the HTML draft, the copy she sees.
    const aside = String(payload.set_aside_lines || '');
    for (const s of e.setAside || []) if (!aside.toLowerCase().includes(s.toLowerCase())) fails.push(`"Set aside" should list "${s}"`);
    if ((e.setAside || []).length && !/Set aside, not counted/.test(String(payload.chase_email_body_html || ''))) fails.push('the red box on the HTML draft should show what was set aside');
    if (e.noSetAside === true && aside) fails.push(`nothing should be set aside, but: ${aside}`);
    if (e.exempt && payload.exempt_seller !== e.exempt) fails.push(`exempt seller should read "${e.exempt}"`);
    // Nothing to ask: the reply is only the thank-you, with no bulleted asks.
    if (e.noEmail === true && /^\s*-\s+/m.test(emailBody(payload))) fails.push('there should be nothing to ask in the email');
    if (process.argv.includes('--show')) {
      realLog(`\n----- ${t.deal} -----\n${emailBody(payload)}\nGLANCE:\n${payload.needs_glance_lines || '(none)'}\nHELD:\n${payload.held_back_lines || '(none)'}\nAUTO-RESOLVED:\n${payload.auto_resolved_lines || '(none)'}`);
    }
  }
  return { t, fails };
}

(async () => {
  if (!files.length) { realLog('No tests matched.'); process.exit(1); }
  let failed = 0;
  let gaps = 0;
  for (const f of files) {
    const { t, fails } = await runOne(f);
    // A PINNED test (one deal's correction, tests/export-learned.js) Keeva does not match yet is a GAP, not a failure.
    const gap = fails.length && t.pending === true;
    if (gap) gaps++; else if (fails.length) failed++;
    realLog(`${gap ? 'GAP ' : fails.length ? 'FAIL' : 'PASS'}  ${t.deal}${t.rule ? `  (${t.rule})` : ''}`);
    for (const x of fails) realLog(`        - ${x}`);
  }
  realLog(`\n${files.length - failed - gaps} of ${files.length} deals pass.${gaps ? ` ${gaps} pinned deal correction(s) Keeva does not match yet (GAP).` : ''}`);
  // THE BUYER PACKAGE (tests/packages): the planner on each deal's real input.
  const pkgs = require('./packages').runPackages(only);
  for (const r of pkgs) {
    realLog(`${r.fails.length ? 'FAIL' : 'PASS'}  package: ${r.t.deal}`);
    for (const x of r.fails) realLog(`        - ${x}`);
  }
  const pkgFailed = pkgs.filter((r) => r.fails.length).length;
  if (pkgs.length) realLog(`${pkgs.length - pkgFailed} of ${pkgs.length} packages pass.`);
  // NO NEW DEAL IN THE CODE (CLAUDE.md standing rule 1): a ratchet on tests/deal-text-baseline.json.
  const { scan, ratchet } = require('./deal-text');
  const dealText = scan();
  const dealCheck = ratchet(dealText);
  realLog(`\n${dealCheck.line}`);
  if (process.argv.includes('--verbose')) for (const h of dealText) realLog(`        - ${h.file}:${h.line} "${h.text}"${h.comment ? ' (comment)' : ''}`);
  // THE EMAIL'S OWN CHECKS (Megan, 2026-12-11: "make sure it sticks"): short form names pass, grouped by form, asked once, addenda beside their forms.
  let checksFailed = 0;
  if (!only.length) {
    realLog('');
    for (const c of ['email-triage', 'form-conditions', 'fhds-rules', 'addendum-batching', 'seller-answer-rules', 'seller-voice', 'intake-claim-guard', 'audit-reuse-extraction', 'drive-share']) {
      const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'checks', `${c}.js`)], { encoding: 'utf8' });
      if (r.status !== 0) checksFailed++;
      realLog(`${r.status === 0 ? 'PASS' : 'FAIL'}  check: ${c}`);
      if (r.status !== 0) realLog(String(r.stderr || r.stdout).split('\n').filter((l) => !/^\[/.test(l)).slice(0, 12).map((l) => `        ${l}`).join('\n'));
    }
  }
  process.exit(failed || pkgFailed || checksFailed || !dealCheck.ok ? 1 : 0);
})();
