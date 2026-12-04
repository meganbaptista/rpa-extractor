// netlify/functions/classifier-model-test.js
//
// THE PAGE for the person-classifier model test (the work is done by
// classifier-model-test-background.js; read its header first).
//
//   /.netlify/functions/classifier-model-test            latest run's report + a Start button
//   /.netlify/functions/classifier-model-test?run=<id>   one run's report
//
// LOCKED (Megan, 2026-12-04: "It shows real email content, so it must not be
// viewable or triggerable by anyone with the URL"). Every view, the JSON too,
// needs the password stored in this site's own Blobs (store
// "classifier-model-test", key "meta/key"; not a Netlify setting, the site is
// at its 4KB settings limit). Set it from the repo folder:
//   KEY=$(openssl rand -hex 24); netlify blobs:set classifier-model-test meta/key "$KEY"; printf %s "$KEY" | pbcopy
// No password stored = the page stays locked. A right password sets a 12-hour
// cookie for this page only (HttpOnly, Secure, SameSite=Strict, so no other
// site can use it). A run starts only from the page's POST button, never a link.
// The background function is not reachable without the run's random nonce,
// which only this page knows and never shows.
//
// Scoring, per model, against the labels the team has on each thread TODAY
// (after any human fix):
//   RIGHT        — confident, and the person is on the thread.
//   SENT WRONG   — confident (would be applied with no human look), and the
//                  person is NOT on the thread. The failure that rejected
//                  Haiku in July: the confidence gate cannot catch it.
//   CLEARED WRONG— confident NO_TAG (the email would be marked read and leave
//                  the queue) on a thread a person was later labelled on.
//   TO A HUMAN   — below the confidence bar or UNSURE: Needs Attention.
// A thread with no person label is "no team label" and is not scored for
// right or wrong. A thread with two people counts as right for either.

const { getStore } = require('@netlify/blobs');
const crypto = require('crypto');
const cfg = require('./lib/routing-config');
const { estimateCost } = require('./lib/usage-log');

const STORE = 'classifier-model-test';
const DEFAULT_MODELS = ['claude-haiku-5-5', 'claude-haiku-4-5', 'claude-sonnet-5-5'];
const MONTHLY_CALLS = 8800; // person-classifier calls in the 30 days to 2026-12-04 (AI USAGE sheet)

const store = () => getStore({
  name: STORE,
  siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID,
  token: process.env.NETLIFY_BLOBS_TOKEN,
});
const esc = (x) => String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const COOKIE = 'cmt';
const PAGE_PATH = '/.netlify/functions/classifier-model-test';
const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const sameHex = (a, b) => {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

/** The stored password's hash, or null when none is set (the page stays locked). */
async function keyHash(s) {
  const key = String((await s.get('meta/key', { type: 'text' }).catch(() => null)) || '').trim();
  return key.length >= 16 ? sha(key) : null;
}

function cookieValue(event) {
  const raw = (event.headers && (event.headers.cookie || event.headers.Cookie)) || '';
  const hit = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  return hit ? hit.slice(COOKIE.length + 1) : '';
}

function formBody(event) {
  const raw = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
  return Object.fromEntries(new URLSearchParams(raw));
}

const loginPage = (note) => ({
  statusCode: 401,
  headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  body: `<html><head><meta charset="utf-8"><title>Classifier model test</title></head>
<body style="font-family:-apple-system,Arial,sans-serif;font-size:14px;margin:40px">
<h3>Classifier model test</h3>${note ? `<p style="color:#b00">${note}</p>` : ''}
<form method="post"><input type="password" name="key" autofocus style="width:340px;padding:6px"> <button>Open</button></form></body></html>`,
});

const html = (body, refresh) => ({
  statusCode: 200,
  headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  body: `<html><head><meta charset="utf-8">${refresh ? '<meta http-equiv="refresh" content="20">' : ''}<title>Classifier model test</title></head>
<body style="font-family:-apple-system,Arial,sans-serif;font-size:13px;margin:20px;max-width:1300px">${body}</body></html>`,
});

async function getMany(s, keys, width = 60) {
  const out = new Array(keys.length);
  let next = 0;
  async function worker() { while (next < keys.length) { const i = next++; out[i] = await s.get(keys[i], { type: 'json' }).catch(() => null); } }
  await Promise.all(Array.from({ length: Math.min(width, keys.length) }, worker));
  return out.filter(Boolean);
}

/**
 * Cost of one call as live traffic would pay it: the rulebook is read from the
 * 1-hour cache (live writes it a handful of times a day), the email itself at
 * full price. Test runs write the cache more often, so their raw cost runs high.
 */
function steadyCost(model, u) {
  if (!u) return null;
  const cached = (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  return estimateCost(model, { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0, cache_read_input_tokens: cached });
}

function judge(answer, truth, threshold) {
  if (!answer || !answer.ok) return 'error';
  const confident = Number(answer.confidence) >= threshold;
  if (!confident || answer.assignee === 'UNSURE') return 'human';
  if (!truth.length) return 'unlabelled';
  if (answer.assignee === 'NO_TAG') return 'cleared-wrong';
  const members = (cfg.PAIRS.find((p) => p.name === answer.assignee) || {}).members || [answer.person || answer.assignee];
  return members.some((m) => truth.includes(m)) ? 'right' : 'sent-wrong';
}

function report(run, results) {
  const threshold = cfg.CLASSIFIER.confidenceThreshold;
  const models = [run.baseline, ...run.models];
  const scored = results.filter((r) => r.answers);
  const stats = models.map((m, i) => {
    const t = { model: m, right: 0, 'sent-wrong': 0, 'cleared-wrong': 0, human: 0, unlabelled: 0, error: 0, agree: 0, cost: 0, costN: 0, autoChoice: 0 };
    for (const r of scored) {
      const a = r.answers[i];
      t[judge(a, r.truth, threshold)] += 1;
      if (a && a.ok && r.answers[0].ok && a.assignee === r.answers[0].assignee) t.agree += 1;
      const c = a && a.ok ? steadyCost(m, a.usage) : null;
      if (c != null) { t.cost += c; t.costN += 1; }
      if (a && a.autoChoice) t.autoChoice += 1;
    }
    t.perCall = t.costN ? t.cost / t.costN : 0;
    return t;
  });
  const pct = (x, n) => (n ? `${Math.round((100 * x) / n)}%` : '-');
  const n = scored.length;
  const head = `<tr style="background:#eee"><th align="left">Model</th><th>Right</th><th>Sent to the WRONG person (confident)</th><th>Cleared but a person was needed (confident)</th><th>To a human (Needs Attention)</th><th>No team label on thread</th><th>Errors</th><th>Same answer as ${esc(run.baseline)}</th><th>Cost / email</th><th>Cost / month at ${MONTHLY_CALLS.toLocaleString()} emails</th></tr>`;
  const rows = stats.map((t, i) => `<tr style="border-top:1px solid #ddd;${t['sent-wrong'] + t['cleared-wrong'] > stats[0]['sent-wrong'] + stats[0]['cleared-wrong'] ? 'background:#fdecea' : ''}">
<td><b>${esc(t.model)}</b>${i === 0 ? ' (today)' : ''}${t.autoChoice ? `<br><small>${t.autoChoice} answered without the forced tool</small>` : ''}</td>
<td align="center">${t.right} (${pct(t.right, n)})</td><td align="center"><b>${t['sent-wrong']}</b></td><td align="center"><b>${t['cleared-wrong']}</b></td>
<td align="center">${t.human} (${pct(t.human, n)})</td><td align="center">${t.unlabelled}</td><td align="center">${t.error}</td>
<td align="center">${i === 0 ? '-' : `${t.agree} (${pct(t.agree, n)})`}</td><td align="center">$${t.perCall.toFixed(4)}</td><td align="center">$${Math.round(t.perCall * MONTHLY_CALLS)}</td></tr>`).join('\n');

  // Every email where a test model's answer differs from today's model, or anyone was confidently wrong.
  const cell = (a, truth) => {
    if (!a) return '';
    if (!a.ok) return `<span style="color:#b00">error: ${esc(a.error)}</span>`;
    const j = judge(a, truth, threshold);
    const color = j === 'right' ? '#2e7d32' : (j === 'sent-wrong' || j === 'cleared-wrong') ? '#b00' : '#555';
    return `<b style="color:${color}">${esc(a.assignee)}</b> @${Number(a.confidence).toFixed(2)}<br><small>${esc(a.reason)}</small>`;
  };
  const diffs = scored.filter((r) => r.answers.some((a, i) => i > 0 && (!a.ok || a.assignee !== r.answers[0].assignee))
    || r.answers.some((a) => ['sent-wrong', 'cleared-wrong'].includes(judge(a, r.truth, threshold))));
  const diffRows = diffs.map((r) => `<tr style="border-top:1px solid #ddd;vertical-align:top">
<td>${esc(r.subject)}<br><small>${esc(r.from)} · ${esc(String(r.at || '').slice(0, 10))}</small></td>
<td><b>${esc(r.truth.join(' + ') || '(none)')}</b>${r.needsAttention ? '<br><small>still Needs Attention</small>' : ''}</td>
${r.answers.map((a) => `<td>${cell(a, r.truth)}</td>`).join('')}</tr>`).join('\n');

  const skipped = results.filter((r) => !r.answers);
  return `<h2>Person-classifier model test</h2>
<p>Run ${esc(run.id)}, started ${esc(run.createdAt)}. <b>${esc(run.status)}</b>: ${results.length} of ${(run.sample || []).length || run.n} emails done${run.error ? ` · <span style="color:#b00">${esc(run.error)}</span>` : ''}.
${n} were scored; ${skipped.filter((r) => r.ruleNow).length} are now decided by a fixed rule (no model asked), ${skipped.filter((r) => r.error).length} could not be read.</p>
<p>A random sample of emails the classifier really routed in the last ${run.days} days, one per thread. Every model got the same input. "Right" and "wrong" are judged against the person labels on the thread <i>today</i>, after any fixes by the team. A wrong answer only counts when it is confident (${threshold} or more), because only then would it be applied with no human look.</p>
<table cellpadding="6" style="border-collapse:collapse">${head}${rows}</table>
<h3>Emails where a model answered differently, or someone was confidently wrong (${diffs.length})</h3>
<table cellpadding="6" style="border-collapse:collapse;font-size:12px">
<tr style="background:#eee"><th align="left">Email</th><th align="left">Team label now</th>${models.map((m) => `<th align="left">${esc(m)}</th>`).join('')}</tr>
${diffRows}</table>`;
}

exports.handler = async (event) => {
  const q = (event && event.queryStringParameters) || {};
  const s = store();
  const isPost = String(event.httpMethod || '').toUpperCase() === 'POST';
  const form = isPost ? formBody(event) : {};

  // THE LOCK. Nothing below runs, and nothing is read, without it.
  const wanted = await keyHash(s);
  if (!wanted) {
    return { statusCode: 403, headers: { 'content-type': 'text/plain' }, body: 'Locked: no password has been set for this page.' };
  }
  if (isPost && form.key != null) {
    if (!sameHex(sha(String(form.key).trim()), wanted)) {
      await new Promise((r) => setTimeout(r, 1000));
      return loginPage('Wrong password.');
    }
    return {
      statusCode: 303,
      headers: {
        location: `${PAGE_PATH}${q.run ? `?run=${encodeURIComponent(q.run)}` : ''}`,
        'set-cookie': `${COOKIE}=${wanted}; Path=${PAGE_PATH}; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`,
        'cache-control': 'no-store',
      },
      body: '',
    };
  }
  if (!sameHex(cookieValue(event), wanted)) return loginPage('');

  if (isPost && form.action === 'start') {
    const latest = await s.get('latest', { type: 'json' }).catch(() => null);
    const prev = latest ? await s.get(`run/${latest.id}`, { type: 'json' }).catch(() => null) : null;
    if (prev && !['done', 'failed', 'stalled'].includes(prev.status) && Date.now() - Date.parse(prev.updatedAt) < 20 * 60 * 1000) {
      return html(`<p>A run is already going (<a href="?run=${esc(prev.id)}">${esc(prev.id)}</a>). Wait for it to finish.</p>`);
    }
    const models = String(form.models || '').split(',').map((x) => x.trim()).filter(Boolean);
    const run = {
      id: new Date().toISOString().replace(/[:.]/g, '-'),
      nonce: crypto.randomBytes(16).toString('hex'),
      n: Math.min(Math.max(parseInt(form.n, 10) || 300, 10), 500),
      days: Math.min(Math.max(parseInt(form.days, 10) || 30, 1), 60),
      baseline: cfg.CLASSIFIER.model,
      models: models.length ? models : DEFAULT_MODELS,
      status: 'queued',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await s.setJSON(`run/${run.id}`, run);
    await s.setJSON('latest', { id: run.id });
    const base = (process.env.URL || 'https://rpa-extractor.netlify.app').replace(/\/$/, '');
    await fetch(`${base}/.netlify/functions/classifier-model-test-background`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ run: run.id, nonce: run.nonce }),
    });
    return { statusCode: 303, headers: { location: `${PAGE_PATH}?run=${encodeURIComponent(run.id)}` }, body: '' };
  }

  const startForm = `<form method="post" style="margin:10px 0;padding:10px;background:#f5f5f5">
<input type="hidden" name="action" value="start">
Emails <input name="n" value="300" size="4"> · last <input name="days" value="30" size="3"> days ·
models <input name="models" value="${esc(DEFAULT_MODELS.join(','))}" size="55">
<button>Start a test run (about $15 for 300)</button></form>`;

  const id = q.run || ((await s.get('latest', { type: 'json' }).catch(() => null)) || {}).id;
  if (!id) return html(`<p>No test has run yet (300 emails take about 10 to 20 minutes).</p>${startForm}`);
  const run = await s.get(`run/${id}`, { type: 'json', consistency: 'strong' }).catch(() => null);
  if (!run) return html(`<p>No run ${esc(id)}.</p>`);
  const { blobs = [] } = await s.list({ prefix: `res/${id}/` }).catch(() => ({ blobs: [] }));
  const results = await getMany(s, blobs.map((b) => b.key));
  const going = !['done', 'failed', 'stalled'].includes(run.status);
  if (q.format === 'json') return { statusCode: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify({ run: { ...run, nonce: undefined }, results }, null, 2) };
  return html(`${going ? '<p style="color:#555">Still running; this page refreshes every 20 seconds.</p>' : startForm}${report(run, results)}`, going);
};

exports._internal = { judge, steadyCost, report, sameHex, sha };
