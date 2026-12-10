// netlify/functions/classifier-model-test.js
//
// THE PAGE for the person-classifier model test (the work is done by
// classifier-model-test-background.js; read its header first).
//
//   /.netlify/functions/classifier-model-test            latest run's report + a Start button
//   /.netlify/functions/classifier-model-test?run=<id>   one run's report
//
// LOCKED by lib/page-lock (one password for the pages that show real email;
// how to set it is in that file). A run starts only from the logged-in POST
// button, never a link. The background function is not reachable without the
// run's random nonce, which only this page knows and never shows.
//
// Two kinds of run:
//   MODELS — today's model and cheaper models, same input.
//   RULE   — today's model on the current rulebook, the same again (Opus
//            changes its mind on ~8% of emails by itself), and the same model
//            with a candidate rule from lib/candidate-rules.js (not live).
//
// Scoring is against the FIRST column (today's routing), not the thread's
// labels: the team removes a person's label once the email is handled
// (Megan, 2026-12-04), so a missing label means "done", not "wrong". A rule
// run also scores the candidate's known cases (who really took them).

const { getStore } = require('@netlify/blobs');
const crypto = require('crypto');
const cfg = require('./lib/routing-config');
const { estimateCost } = require('./lib/usage-log');
const pageLock = require('./lib/page-lock');
const candidates = require('./lib/candidate-rules');

const STORE = 'classifier-model-test';
const DEFAULT_MODELS = ['claude-haiku-5-5', 'claude-haiku-4-5', 'claude-sonnet-5-5'];
const MONTHLY_CALLS = 8800; // person-classifier calls in the 30 days to 2026-12-04 (AI USAGE sheet)

const store = () => getStore({
  name: STORE,
  siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID,
  token: process.env.NETLIFY_BLOBS_TOKEN,
});
const esc = (x) => String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const PAGE_PATH = '/.netlify/functions/classifier-model-test';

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

/** What routing would DO with an answer: a person, NO_TAG (cleared), HUMAN (Needs Attention) or error. */
function action(a, threshold) {
  if (!a || !a.ok) return 'error';
  if (Number(a.confidence) < threshold || a.assignee === 'UNSURE') return 'HUMAN';
  return a.assignee;
}

/** One column against the first: how its actions differ from today's routing. */
function compare(base, other) {
  if (other === base) return 'same';
  if (other === 'error' || base === 'error') return 'error';
  if (other === 'HUMAN') return 'toHuman';
  if (base === 'HUMAN') return 'fromHuman';
  if (other === 'NO_TAG') return 'nowCleared';
  if (base === 'NO_TAG') return 'nowPerson';
  return 'otherPerson';
}

// Exact match, pairs included: "Jill+Belle" is right only for a "Jill+Belle" case,
// and a "Jill" case answered "Jill+Belle" is wrong (Belle got a label she should not).
const people = (x) => String(x || '').split(/\s*\+\s*/).filter(Boolean).sort().join('+');
const hits = (a, who) => people(a) === people(who);

function report(run, results) {
  const threshold = cfg.CLASSIFIER.confidenceThreshold;
  const cols = Array.isArray(run.variants) && run.variants.length
    ? run.variants : [run.baseline, ...run.models].map((m) => ({ label: m, model: m }));
  const known = (run.candidate && candidates.CANDIDATES[run.candidate] && candidates.CANDIDATES[run.candidate].mustInclude) || {};
  const scored = results.filter((r) => r.answers);
  const n = scored.length;
  const stats = cols.map((col, i) => {
    const t = { same: 0, otherPerson: 0, nowCleared: 0, nowPerson: 0, toHuman: 0, fromHuman: 0, error: 0, human: 0, cost: 0, costN: 0, knownRight: 0, knownN: 0, moves: {} };
    for (const r of scored) {
      const a = r.answers[i];
      const act = action(a, threshold);
      if (act === 'HUMAN') t.human += 1;
      if (act === 'error') t.error += 1;
      if (i > 0) {
        const base = action(r.answers[0], threshold);
        const k = compare(base, act);
        if (k !== 'error') t[k] += 1;
        if (base !== act) t.moves[`${base} -> ${act}`] = (t.moves[`${base} -> ${act}`] || 0) + 1;
      }
      const who = known[r.messageId];
      if (who) { t.knownN += 1; if (hits(act, who)) t.knownRight += 1; }
      const cost = a && a.ok ? steadyCost(a.model || cols[i].model, a.usage) : null;
      if (cost != null) { t.cost += cost; t.costN += 1; }
    }
    t.perCall = t.costN ? t.cost / t.costN : 0;
    return t;
  });
  const pct = (x) => (n ? ` (${Math.round((100 * x) / n)}%)` : '');
  const knownCol = Object.keys(known).length > 0;
  const head = `<tr style="background:#eee"><th align="left">Version</th><th>Same action as the first column</th><th>Confidently a DIFFERENT person</th><th>Now cleared (no label)</th><th>Now a person where the first cleared</th><th>Now Needs Attention</th><th>Now sure where the first asked a human</th><th>Needs Attention in total</th>${knownCol ? '<th>Known cases right</th>' : ''}<th>Errors</th><th>Cost / email</th><th>Cost / month at ${MONTHLY_CALLS.toLocaleString()} emails</th></tr>`;
  const cellN = (t, k, i) => (i === 0 ? '-' : `${t[k]}${pct(t[k])}`);
  const rows = stats.map((t, i) => `<tr style="border-top:1px solid #ddd">
<td><b>${esc(cols[i].label)}</b></td><td align="center">${cellN(t, 'same', i)}</td><td align="center">${cellN(t, 'otherPerson', i)}</td><td align="center">${cellN(t, 'nowCleared', i)}</td><td align="center">${cellN(t, 'nowPerson', i)}</td><td align="center">${cellN(t, 'toHuman', i)}</td><td align="center">${cellN(t, 'fromHuman', i)}</td><td align="center">${t.human}${pct(t.human)}</td>${knownCol ? `<td align="center">${t.knownRight} of ${t.knownN}</td>` : ''}<td align="center">${t.error}</td><td align="center">$${t.perCall.toFixed(4)}</td><td align="center">$${Math.round(t.perCall * MONTHLY_CALLS)}</td></tr>`).join('\n');
  const moves = stats.slice(1).map((t, j) => {
    const list = Object.entries(t.moves).sort((x, y) => y[1] - x[1]);
    return list.length ? `<p><b>${esc(cols[j + 1].label)}</b>, changes from the first column: ${list.map(([k, v]) => `${esc(k)} <b>${v}</b>`).join(' · ')}</p>` : '';
  }).join('');

  const cell = (a, who) => {
    if (!a) return '';
    if (!a.ok) return `<span style="color:#b00">error: ${esc(a.error)}</span>`;
    const act = action(a, threshold);
    const color = who ? (hits(act, who) ? '#2e7d32' : '#b00') : act === 'HUMAN' ? '#555' : '#000';
    return `<b style="color:${color}">${esc(a.assignee)}</b> @${Number(a.confidence).toFixed(2)}${act === 'HUMAN' ? ' <small>(Needs Attention)</small>' : ''}<br><small>${esc(a.reason)}</small>`;
  };
  const diffs = scored.filter((r) => known[r.messageId]
    || r.answers.some((a, i) => i > 0 && action(a, threshold) !== action(r.answers[0], threshold)));
  const diffRows = diffs.map((r) => `<tr style="border-top:1px solid #ddd;vertical-align:top">
<td>${esc(r.subject)}<br><small>${esc(r.from)} · ${esc(String(r.at || '').slice(0, 10))}</small></td>
<td>${known[r.messageId] ? `<b>${esc(known[r.messageId])}</b> <small>(took it)</small>` : '<small>not known</small>'}</td>
${r.answers.map((a) => `<td>${cell(a, known[r.messageId])}</td>`).join('')}</tr>`).join('\n');

  const skipped = results.filter((r) => !r.answers);
  const what = run.candidate
    ? `Rule test: <b>${esc((candidates.CANDIDATES[run.candidate] || {}).title || run.candidate)}</b>. Past emails ${run.filter ? `matching "${esc(run.filter)}" ` : ''}from the last ${run.days} days, one per thread, plus the known cases. The second column re-asks the same question with nothing changed: its differences are noise, and the new rule only counts for what it changes beyond that.`
    : `A random sample of emails the classifier really routed in the last ${run.days} days, one per thread. Every model got the same input.`;
  return `<h2>Person-classifier test</h2>
<p>Run ${esc(run.id)}, started ${esc(run.createdAt)}. <b>${esc(run.status)}</b>: ${results.length} of ${(run.sample || []).length || run.n} emails done${run.error ? ` · <span style="color:#b00">${esc(run.error)}</span>` : ''}.
${n} were scored; ${skipped.filter((r) => r.ruleNow).length} are now decided by a fixed rule (no model asked), ${skipped.filter((r) => r.error).length} could not be read.</p>
<p>${what} Everything is compared with the first column, today's routing. An answer below ${threshold} confidence, or UNSURE, goes to Needs Attention.${knownCol ? ' "Known cases" are emails a person later took by hand: green = this version picked them, red = it did not.' : ''}</p>
<table cellpadding="6" style="border-collapse:collapse">${head}${rows}</table>
${moves}
<h3>Emails where a version acts differently from the first column${knownCol ? ', and every known case' : ''} (${diffs.length})</h3>
<table cellpadding="6" style="border-collapse:collapse;font-size:12px">
<tr style="background:#eee"><th align="left">Email</th><th align="left">Who took it</th>${cols.map((c) => `<th align="left">${esc(c.label)}</th>`).join('')}</tr>
${diffRows}</table>`;
}

exports.handler = async (event) => {
  const q = (event && event.queryStringParameters) || {};
  const s = store();
  const isPost = String(event.httpMethod || '').toUpperCase() === 'POST';
  const form = isPost ? pageLock.formBody(event) : {};

  // THE LOCK (lib/page-lock). Nothing below runs, and nothing is read, without it.
  const lock = await pageLock.guard(event, { path: PAGE_PATH });
  if (lock) return lock;

  if (isPost && form.action === 'start') {
    const latest = await s.get('latest', { type: 'json' }).catch(() => null);
    const prev = latest ? await s.get(`run/${latest.id}`, { type: 'json' }).catch(() => null) : null;
    if (prev && !['done', 'failed', 'stalled'].includes(prev.status) && Date.now() - Date.parse(prev.updatedAt) < 20 * 60 * 1000) {
      return html(`<p>A run is already going (<a href="?run=${esc(prev.id)}">${esc(prev.id)}</a>). Wait for it to finish.</p>`);
    }
    const models = String(form.models || '').split(',').map((x) => x.trim()).filter(Boolean);
    const cand = form.candidate && candidates.CANDIDATES[form.candidate] ? form.candidate : null;
    const ruleRun = cand ? {
      candidate: cand,
      filter: candidates.CANDIDATES[cand].filter || null,
      include: Object.keys(candidates.CANDIDATES[cand].mustInclude || {}),
      models: [],
      variants: [
        { label: `${cfg.CLASSIFIER.model}, current rules`, model: cfg.CLASSIFIER.model },
        { label: 'Same again (noise)', model: cfg.CLASSIFIER.model },
        { label: 'With the new rule', model: cfg.CLASSIFIER.model, candidate: cand },
      ],
    } : {};
    const run = {
      id: new Date().toISOString().replace(/[:.]/g, '-'),
      nonce: crypto.randomBytes(16).toString('hex'),
      n: Math.min(Math.max(parseInt(form.n, 10) || 300, 10), 500),
      days: Math.min(Math.max(parseInt(form.days, 10) || 30, 1), 60),
      baseline: cfg.CLASSIFIER.model,
      models: models.length ? models : DEFAULT_MODELS,
      ...ruleRun,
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
<button>Start a model test (about $15 for 300)</button></form>
${Object.entries(candidates.CANDIDATES).map(([key, c]) => `<form method="post" style="margin:10px 0;padding:10px;background:#f5f5f5">
<input type="hidden" name="action" value="start"><input type="hidden" name="candidate" value="${esc(key)}">
Rule test: <b>${esc(c.title)}</b> (not live) · emails <input name="n" value="300" size="4"> · last <input name="days" value="45" size="3"> days
<button>Start a rule test (about $25 for 300)</button></form>`).join('')}`;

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

exports._internal = { action, compare, steadyCost, report };
