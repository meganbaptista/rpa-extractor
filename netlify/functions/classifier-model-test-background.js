// netlify/functions/classifier-model-test-background.js
//
// CAN THE PERSON-CLASSIFIER RUN ON A CHEAPER MODEL? (Megan, 2026-12-04:
// "check whether person-classifier can use the cheap model ... make sure your
// test size is large enough, a few hundred, not 20.")
//
// Started and read from classifier-model-test.js (the page). This function:
//   1. Draws a random sample of past emails the classifier really routed (one
//      per thread, last 30 days) from the router's shadow log.
//   2. For each one, rebuilds the classifier's input the way the router does
//      (side, label hints, attachments), and asks the current model AND each
//      test model the same question on byte-identical input. A RULE test asks
//      the current model with the current rulebook, again (noise), and with a
//      candidate rule from lib/candidate-rules.js (never live).
//   3. Saves each answer for the page to score against today's routing.
//
// SAFE: nothing in Gmail changes. The router runs with its classifier swapped
// for the test, and its decision is thrown away (it never reaches the code
// that labels mail). The skip gate is not re-run: every sampled email already
// passed it in production. Spend is logged to the AI USAGE sheet with the note
// "model-test".
//
// A background function has 15 minutes. Work is saved per email, and when
// time runs low the function starts itself again to finish the rest.

const { getStore } = require('@netlify/blobs');
const gmail = require('./lib/gmail');
const cfg = require('./lib/routing-config');
const router = require('./lib/email-router');
const personClassifier = require('./lib/person-classifier');
const candidates = require('./lib/candidate-rules');

const STORE = 'classifier-model-test';
const SHADOW = 'email-router-shadow';
const TIME_BUDGET_MS = 11 * 60 * 1000;
const WIDTH = 8;

const store = (name) => getStore({
  name,
  siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID,
  token: process.env.NETLIFY_BLOBS_TOKEN,
});

const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * What each email is asked. A model run: today's model, then each test model.
 * A rule run (run.variants set by the page): today's model on the current
 * rulebook, the same again (how much Opus changes its mind by itself), and the
 * same model with a candidate rule from lib/candidate-rules.js.
 */
function variantsOf(run) {
  if (Array.isArray(run.variants) && run.variants.length) return run.variants;
  return [run.baseline, ...run.models].map((m) => ({ label: m, model: m }));
}

/**
 * Random emails the classifier really decided in the last `days` days, one per
 * thread. `include` message ids go first; `filter` (a lib/candidate-rules
 * FILTERS name) narrows the rest.
 */
async function drawSample(n, days, { filter = null, include = [] } = {}) {
  const s = store(SHADOW);
  const now = Date.now();
  const dates = Array.from({ length: days }, (_, i) => utcDate(now - i * 86400000));
  const lists = await Promise.all(dates.map((d) => s.list({ prefix: `${d}/` }).catch(() => ({ blobs: [] }))));
  const all = lists.flatMap((l) => (l.blobs || []).map((b) => b.key));
  const wanted = new Set(include);
  const keys = [...all.filter((k) => wanted.has(k.split('/').pop())), ...shuffle(all.filter((k) => !wanted.has(k.split('/').pop())))];
  const keep = (filter && candidates.FILTERS[filter]) || (() => true);
  const picked = [];
  const threads = new Set();
  for (let i = 0; i < keys.length && picked.length < n; i += 200) {
    const recs = await Promise.all(keys.slice(i, i + 200).map((k) => s.get(k, { type: 'json' }).catch(() => null)));
    for (const r of recs) {
      if (!r || r.mode !== 'live' || !r.classifier || !r.messageId) continue;
      if (!wanted.has(r.messageId) && !keep(r)) continue;
      if (r.threadId && threads.has(r.threadId)) continue;
      if (r.threadId) threads.add(r.threadId);
      picked.push({
        messageId: r.messageId,
        threadId: r.threadId || null,
        at: r.at,
        subject: r.subject || '',
        from: r.from || '',
        logged: {
          assignee: r.classifier.assignee || null,
          person: r.classifier.person || null,
          confidence: r.classifier.confidence,
          reason: r.classifier.reason || '',
        },
        plannedLabel: r.plannedLabel || null,
      });
      if (picked.length >= n) break;
    }
  }
  return picked;
}

const personByLabel = () => new Map(cfg.ROSTER.map((p) => [String(p.personLabel).toLowerCase(), p.name]));

/** One email: re-ask every model on identical input, beside the thread's labels today. */
async function testOne(item, run, allLabels) {
  const message = await gmail.getMessage(item.messageId);
  const threadLabelIds = await gmail.getThreadLabelIds(message.threadId);
  const byId = new Map(allLabels.map((l) => [l.id, l.name]));
  const names = (threadLabelIds || []).map((id) => byId.get(id)).filter(Boolean);

  // What the team's labels say NOW, after anyone moved or fixed it.
  const people = personByLabel();
  const truth = [...new Set(names.map((n) => people.get(String(n).toLowerCase())).filter(Boolean))];
  const needsAttention = names.includes(cfg.LABELS.needsAttention);

  // The labels the router saw when the email first came in: everything except
  // what routing itself added afterwards (person labels, Needs Attention, the
  // phishing warning). Otherwise "already assigned" would skip the classifier.
  const added = new Set([...people.keys(), cfg.LABELS.needsAttention, cfg.LABELS.phishing].map((x) => String(x).toLowerCase()));
  const routingLabels = names.filter((n) => !added.has(String(n).toLowerCase()));

  let answers = null;
  const classify = async (msg, opts) => {
    const settled = await Promise.all(variantsOf(run).map((v) =>
      personClassifier.classify(msg, { ...opts, ...(v.candidate ? { roster: candidates.rosterWith(v.candidate) } : {}), model: v.model, note: `model-test ${run.id}` })
        .then((r) => ({ model: v.model, label: v.label, ok: true, assignee: r.assignee, person: r.person, confidence: r.confidence, reason: r.reason, side: r.side, usage: r.usage || null, autoChoice: !!r.autoChoice }))
        .catch((e) => ({ model: v.model, label: v.label, ok: false, error: String(e.message || e).slice(0, 300) }))));
    answers = settled;
    const base = settled[0];
    if (!base.ok) throw new Error(`baseline failed: ${base.error}`);
    return { assignee: base.assignee, person: base.person, personLabels: [], noTag: base.assignee === personClassifier.NO_TAG, unsure: base.assignee === personClassifier.UNSURE, side: base.side, confidence: base.confidence, reason: base.reason };
  };
  const runSkipGate = async () => ({ skip: false, deciding_rule: 'model-test', reason: '(skip gate not re-run)', confidence: '' });

  const decision = await router.route(message, routingLabels, { classify, runSkipGate });
  return {
    ...item,
    truth,
    needsAttention,
    answers,
    // The email is now decided by a fixed rule added after it was routed, so no model is asked today.
    ruleNow: answers ? null : String(decision.reason || decision.deciding_rule || '').slice(0, 200),
  };
}

exports.handler = async (event) => {
  let body = {};
  try { body = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : {}; } catch { body = {}; }
  const q = { ...(event.queryStringParameters || {}), ...body };
  const runId = String(q.run || '').trim();
  const s = store(STORE);
  const run = runId ? await s.get(`run/${runId}`, { type: 'json', consistency: 'strong' }).catch(() => null) : null;
  // Only a run the page created, with its nonce, and not finished.
  if (!run || !q.nonce || q.nonce !== run.nonce || run.status === 'done') return { statusCode: 403 };

  const started = Date.now();
  const save = (patch) => { Object.assign(run, patch, { updatedAt: new Date().toISOString() }); return s.setJSON(`run/${runId}`, run).catch(() => undefined); };

  try {
    if (!run.sample) {
      await save({ status: 'sampling' });
      const sample = await drawSample(run.n, run.days, { filter: run.filter, include: run.include || [] });
      await save({ sample: sample.map((x) => x.messageId), status: 'running' });
      await Promise.all(sample.map((x) => s.setJSON(`item/${runId}/${x.messageId}`, x)));
    }
    const allLabels = await gmail.listLabels();
    const doneList = await s.list({ prefix: `res/${runId}/` }).catch(() => ({ blobs: [] }));
    const done = new Set((doneList.blobs || []).map((b) => b.key.split('/').pop()));
    const todo = run.sample.filter((id) => !done.has(id));

    let next = 0;
    let outOfTime = false;
    async function worker() {
      while (next < todo.length) {
        if (Date.now() - started > TIME_BUDGET_MS) { outOfTime = true; return; }
        const id = todo[next++];
        const item = await s.get(`item/${runId}/${id}`, { type: 'json' }).catch(() => null) || { messageId: id };
        let res;
        try { res = await testOne(item, run, allLabels); } catch (e) { res = { ...item, error: String(e.message || e).slice(0, 300) }; }
        await s.setJSON(`res/${runId}/${id}`, res).catch(() => undefined);
      }
    }
    await Promise.all(Array.from({ length: WIDTH }, worker));

    if (outOfTime) {
      await save({ status: 'running', legs: (run.legs || 1) + 1 });
      const base = (process.env.URL || 'https://rpa-extractor.netlify.app').replace(/\/$/, '');
      await fetch(`${base}/.netlify/functions/classifier-model-test-background`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ run: runId, nonce: run.nonce }),
      }).catch((e) => save({ status: 'stalled', error: `could not restart: ${e.message}` }));
    } else {
      await save({ status: 'done', finishedAt: new Date().toISOString() });
    }
  } catch (e) {
    await save({ status: 'failed', error: String(e.message || e).slice(0, 500) });
  }
  return { statusCode: 202 };
};

module.exports._internal = { drawSample, testOne, variantsOf };
