// node checks/classifier-model-test.js
// The person-classifier model test, offline: fake Gmail, fake Anthropic API.
// 1. Live routing (no model given) sends exactly the request it always did.
// 2. A test model is sent its own id, more room, and falls back to tool_choice auto on a 400.
// 3. testOne strips routing-added labels, asks every model the same input, and reads the team's labels.
// 4. A RULE test: only the candidate column sees the candidate rule; live never does;
//    the sample takes the known cases first, then only matching emails.
// 5. Scoring is against the first column (today's routing), not thread labels.
process.env.ANTHROPIC_API_KEY = 'test';
const assert = require('assert');
// In-memory Blobs, installed before any function module loads.
const MEM = new Map();
const memStore = () => ({
  get: async (k, o) => { if (!MEM.has(k)) return null; const v = MEM.get(k); return o && o.type === 'json' ? JSON.parse(v) : v; },
  setJSON: async (k, v) => { MEM.set(k, JSON.stringify(v)); },
  list: async ({ prefix = '' } = {}) => ({ blobs: [...MEM.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
});
const blobsPath = require.resolve('@netlify/blobs', { paths: [require('path').join(__dirname, '../netlify/functions')] });
require(blobsPath);
require.cache[blobsPath].exports = { ...require.cache[blobsPath].exports, getStore: memStore };
const fns = '../netlify/functions/';
const gmail = require(fns + 'lib/gmail');
const cfg = require(fns + 'lib/routing-config');
const usageLog = require(fns + 'lib/usage-log');
usageLog.logUsage = async () => true;
const pc = require(fns + 'lib/person-classifier');
const ROSTER = cfg.ROSTER;
const [P1, P2] = ROSTER;

const sent = [];
let reply = () => ({ status: 200, json: { content: [{ type: 'tool_use', name: 'assign_person', input: { assignee: P1.name, side: 'buyer', confidence: 0.9, reason: 'r' } }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 8000 }, stop_reason: 'tool_use' } });
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body); sent.push(body);
  const r = reply(body);
  return { ok: r.status === 200, status: r.status, headers: { get: () => null }, json: async () => r.json, text: async () => JSON.stringify(r.json) };
};
const msg = { id: 'm1', threadId: 't1', headers: { subject: 'Re: escrow docs', from: 'Agent <a@example.com>' }, bodyText: 'please see attached', newestText: 'please see attached', attachments: [] };

(async () => {
  // 1. Live path unchanged.
  const live = await pc.classify(msg, {});
  const b = sent.pop();
  assert.strictEqual(b.model, cfg.CLASSIFIER.model);
  assert.strictEqual(b.max_tokens, 1024);
  assert.deepStrictEqual(b.tool_choice, { type: 'tool', name: 'assign_person' });
  assert.strictEqual(live.model, undefined); assert.strictEqual(live.usage, undefined);
  assert.strictEqual(live.person, P1.name);
  console.log('PASS live request unchanged (model, max_tokens, forced tool, no test fields)');

  // 2. Test model + tool_choice fallback.
  reply = (body) => body.tool_choice.type === 'tool'
    ? { status: 400, json: { error: { message: 'tool_choice forces tool use is not supported with thinking' } } }
    : { status: 200, json: { content: [{ type: 'thinking', thinking: '' }, { type: 'tool_use', name: 'assign_person', input: { assignee: P2.name, side: 'seller', confidence: 0.8, reason: 'r2' } }], usage: { input_tokens: 90, output_tokens: 50 }, stop_reason: 'tool_use' } };
  const t = await pc.classify(msg, { model: 'claude-haiku-5-5' });
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0].model, 'claude-haiku-5-5'); assert.strictEqual(sent[0].max_tokens, 4096);
  assert.deepStrictEqual(sent[1].tool_choice, { type: 'auto' });
  assert.strictEqual(t.person, P2.name); assert.strictEqual(t.autoChoice, true); assert.ok(t.usage);
  sent.length = 0;
  console.log('PASS test model gets its own id, 4096 tokens, auto tool_choice after a 400');

  // 3. testOne.
  reply = (body) => ({ status: 200, json: { content: [{ type: 'tool_use', name: 'assign_person', input: { assignee: body.model === cfg.CLASSIFIER.model ? P1.name : 'NO_TAG', side: 'buyer', confidence: 0.95, reason: body.model } }], usage: { input_tokens: 100, output_tokens: 20 }, stop_reason: 'tool_use' } });
  const labels = [{ id: 'L1', name: P1.personLabel }, { id: 'L2', name: cfg.LABELS.needsAttention }, { id: 'L3', name: 'Some Other Label' }];
  gmail.getMessage = async () => msg;
  gmail.getThreadLabelIds = async () => ['L1', 'L2', 'L3'];
  const bg = require(fns + 'classifier-model-test-background');
  const run = { id: 'r', baseline: cfg.CLASSIFIER.model, models: ['claude-haiku-5-5', 'claude-haiku-4-5'] };
  const res = await bg._internal.testOne({ messageId: 'm1', subject: 's' }, run, labels);
  assert.deepStrictEqual(res.truth, [P1.name]);
  assert.strictEqual(res.needsAttention, true);
  assert.strictEqual(res.answers.length, 3);
  assert.deepStrictEqual(res.answers.map((a) => a.assignee), [P1.name, 'NO_TAG', 'NO_TAG']);
  const userTexts = new Set(sent.map((x) => x.messages[0].content));
  const systems = new Set(sent.map((x) => x.system[0].text));
  assert.strictEqual(userTexts.size, 1, 'every model saw the same email input');
  assert.strictEqual(systems.size, 1, 'every model saw the same rulebook');
  assert.ok(!/usually\s+(Belle|Jill|Ethan|Edelyn|Allana|Megan|Lovely)\b.*Needs Attention/.test([...userTexts][0]));
  console.log('PASS testOne: thread already assigned still reaches the classifier, all models get identical input, team label read');

  // 4. Rule test.
  const candidates = require(fns + 'lib/candidate-rules');
  // A fixture candidate, so the check does not depend on which real rules are under test.
  const candId = 'check-fixture';
  candidates.CANDIDATES[candId] = {
    title: 'Check fixture', roster: { Allana: ' CHECK-FIXTURE-MARKER: counter offers are Allana\'s.' },
    filter: 'jill-allana', mustInclude: { '1a00000000000abc': 'Allana' },
  };
  const cand = candidates.CANDIDATES[candId];
  const marker = Object.values(cand.roster)[0].trim().slice(0, 40);
  sent.length = 0;
  const ruleRun = { id: 'rr', baseline: cfg.CLASSIFIER.model, models: [], variants: [
    { label: 'current', model: cfg.CLASSIFIER.model }, { label: 'again', model: cfg.CLASSIFIER.model },
    { label: 'new', model: cfg.CLASSIFIER.model, candidate: candId }] };
  const rr = await bg._internal.testOne({ messageId: 'm1', subject: 's' }, ruleRun, labels);
  assert.deepStrictEqual(rr.answers.map((a) => a.label), ['current', 'again', 'new']);
  assert.deepStrictEqual(sent.map((x) => x.system[0].text.includes(marker)), [false, false, true]);
  assert.strictEqual(new Set(sent.map((x) => x.messages[0].content)).size, 1, 'same email input for every column');
  sent.length = 0;
  await pc.classify(msg, {});
  assert.ok(!sent[0].system[0].text.includes(marker), 'live routing never sees the candidate rule');
  const fs = require('fs'); const path = require('path');
  const libDir = path.join(__dirname, '../netlify/functions/lib');
  const users = fs.readdirSync(path.join(__dirname, '../netlify/functions')).concat(fs.readdirSync(libDir).map((f) => 'lib/' + f))
    .filter((f) => f.endsWith('.js') && /require\([^)]*candidate-rules/.test(fs.readFileSync(path.join(__dirname, '../netlify/functions', f), 'utf8')))
    .filter((f) => f !== 'lib/candidate-rules.js');
  assert.deepStrictEqual(users.sort(), ['classifier-model-test-background.js', 'classifier-model-test.js'], users.join());
  sent.length = 0;
  console.log('PASS rule test: only the candidate column gets the new rule; live routing and the router never load it');

  // A candidate with extra notes and no-tag cases: they reach only its column too.
  const c2 = candidates.CANDIDATES['unsure-topic-owners'];
  const noteMark = c2.notes[0].slice(0, 40); const noTagMark = c2.noTag[0].slice(0, 40);
  sent.length = 0;
  await bg._internal.testOne({ messageId: 'm1', subject: 's' }, { ...ruleRun, variants: [ruleRun.variants[0], { label: 'new', model: cfg.CLASSIFIER.model, candidate: 'unsure-topic-owners' }] }, labels);
  assert.deepStrictEqual(sent.map((x) => x.system[0].text.includes(noteMark) && x.system[0].text.includes(noTagMark)), [false, true]);
  sent.length = 0;
  await pc.classify(msg, {});
  assert.ok(!sent[0].system[0].text.includes(noteMark) && !sent[0].system[0].text.includes(noTagMark));
  const liveSystem = sent[0].system[0].text;
  assert.strictEqual(liveSystem, pc._internal.buildSystem(cfg.ROSTER, cfg.ROUTING_NOTES, cfg.NO_TAG_RULES, cfg.PAIRS), 'live rulebook byte-identical');
  sent.length = 0;

  // A candidate with a pair and exact-text edits: only its column offers Jill+Belle
  // and carries the edited words; the live rulebook keeps the old words.
  sent.length = 0;
  await bg._internal.testOne({ messageId: 'm1', subject: 's' }, { ...ruleRun, variants: [ruleRun.variants[0], { label: 'new', model: cfg.CLASSIFIER.model, candidate: 'close-date-jill-belle' }] }, labels);
  const enums = sent.map((x) => JSON.stringify(x.tools || x.tool || x));
  assert.deepStrictEqual(enums.map((t) => t.includes('Jill+Belle')), [false, true], 'only the candidate column can answer Jill+Belle');
  assert.deepStrictEqual(sent.map((x) => x.system[0].text.includes('Belle updates the date in Process Street')), [false, true]);
  assert.ok(sent[0].system[0].text.includes('Belle keeps emails that only STATE or CONFIRM'), 'live words unchanged in the first column');
  assert.ok(!sent[1].system[0].text.includes('NOT BELLE\'S: an ETA'), 'the old Belle sentence is gone from the candidate column');
  candidates.CANDIDATES['bad-edit'] = { title: 'x', edits: [['this text is not in the rulebook', 'y']], mustInclude: {} };
  assert.throws(() => candidates.rulebookFor('bad-edit'), /matched 0 times/);
  delete candidates.CANDIDATES['bad-edit'];
  console.log('PASS pair candidate: Jill+Belle and the edited words reach only its column; an edit that does not match stops the run');
  sent.length = 0;
  const keepNA = candidates.FILTERS[c2.filter];
  assert.ok(keepNA({ messageId: 'aaa1', classifier: { assignee: 'UNSURE', confidence: 0.4 } }));
  assert.ok(keepNA({ messageId: 'aaa1', classifier: { assignee: 'Belle', confidence: 0.55 } }));
  assert.ok(keepNA({ messageId: 'aaa3', classifier: { assignee: 'Belle', confidence: 0.9 } }), '1 in 3 confident kept (0xaaa3 % 3 = 0)');
  assert.ok(!keepNA({ messageId: 'aaa1', classifier: { assignee: 'Belle', confidence: 0.9 } }));
  console.log('PASS topic-owner rule: its notes and no-action cases reach only its column; live rulebook byte-identical; sample = Needs Attention + 1 in 3 confident');

  // Sample: known cases first, then only emails the filter keeps, one per thread.
  const today = new Date().toISOString().slice(0, 10);
  const shadow = (id, extra) => MEM.set(`${today}/${id}`, JSON.stringify({ mode: 'live', messageId: id, threadId: 't-' + id, at: today, subject: 'x', from: 'y', classifier: { assignee: 'Belle', confidence: 0.9 }, ...extra }));
  const knownId = Object.keys(cand.mustInclude)[0];
  shadow(knownId, {});
  shadow('jill1', { classifier: { assignee: 'Jill', confidence: 0.55 } });
  shadow('counter1', { subject: 'Re: SCO 1 needs buyer signature' });
  shadow('belle1', {});
  shadow('belle2', {});
  const smp = await bg._internal.drawSample(10, 2, { filter: cand.filter, include: Object.keys(cand.mustInclude) });
  assert.deepStrictEqual(smp.map((x) => x.messageId).sort(), [knownId, 'jill1', 'counter1'].sort());
  assert.strictEqual(smp[0].messageId, knownId);
  for (const k of [...MEM.keys()]) if (k.startsWith(today + '/')) MEM.delete(k);
  console.log('PASS rule sample: known cases first, then only Jill/Allana or counter-offer emails');

  // 5. Scoring against the first column.
  const { action, compare, steadyCost, report } = require(fns + 'classifier-model-test')._internal;
  const A = (assignee, confidence) => action({ ok: true, assignee, confidence }, 0.7);
  assert.strictEqual(A(P1.name, 0.9), P1.name);
  assert.strictEqual(A(P1.name, 0.55), 'HUMAN');
  assert.strictEqual(A('UNSURE', 0.9), 'HUMAN');
  assert.strictEqual(A('NO_TAG', 0.9), 'NO_TAG');
  assert.strictEqual(action({ ok: false }, 0.7), 'error');
  assert.strictEqual(compare('Jill', 'Jill'), 'same');
  assert.strictEqual(compare('Jill', 'Allana'), 'otherPerson');
  assert.strictEqual(compare('Jill', 'HUMAN'), 'toHuman');
  assert.strictEqual(compare('HUMAN', 'Allana'), 'fromHuman');
  assert.strictEqual(compare('Jill', 'NO_TAG'), 'nowCleared');
  assert.strictEqual(compare('NO_TAG', 'Jill'), 'nowPerson');
  const ans = (assignee, confidence) => ({ ok: true, assignee, confidence, reason: 'r' });
  const html = report({ id: 'x', status: 'done', candidate: candId, days: 45, n: 2, variants: ruleRun.variants, sample: [knownId, 'z'] }, [
    { messageId: knownId, subject: 'known one', answers: [ans('Jill', 0.55), ans('Jill', 0.55), ans(cand.mustInclude[knownId], 0.9)] },
    { messageId: 'z', subject: 'other', answers: [ans('Jill', 0.9), ans('Jill', 0.9), ans('Jill', 0.9)] },
  ]);
  assert.ok(html.includes('0 of 1') && html.includes('1 of 1'), 'known cases scored per column');
  assert.ok(html.includes('HUMAN -&gt; ' + cand.mustInclude[knownId]), 'changes listed');
  assert.ok(!html.includes('>other<'), 'an email every column agrees on is not listed');
  const opus = steadyCost('claude-opus-4-8', { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 8000 });
  const h55 = steadyCost('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 8000 });
  assert.ok(Math.abs(opus - 0.014) < 0.0002, opus); assert.ok(h55 < opus / 40, h55);
  console.log('PASS scoring against today\'s routing, known cases, and cost per email');
  // 5. THE LOCK on the page.
  const page = require(fns + 'classifier-model-test').handler;
  const SECRET_SUBJECT = 'Re: private escrow subject';
  MEM.set('latest', JSON.stringify({ id: 'r1' }));
  MEM.set('run/r1', JSON.stringify({ id: 'r1', nonce: 'n0nce-r1', status: 'done', baseline: cfg.CLASSIFIER.model, models: ['claude-haiku-5-5'], n: 1, days: 30, sample: ['m1'], createdAt: 'x', updatedAt: new Date().toISOString() }));
  MEM.set('res/r1/m1', JSON.stringify({ messageId: 'm1', subject: SECRET_SUBJECT, from: 'x', truth: [P1.name], answers: [{ ok: true, assignee: P1.name, person: P1.name, confidence: 0.9, reason: 'r' }, { ok: true, assignee: P2.name, person: P2.name, confidence: 0.9, reason: 'r' }] }));
  const leaks = (r) => JSON.stringify(r).includes(SECRET_SUBJECT) || JSON.stringify(r).includes('n0nce-r1');
  const call = (o) => page({ httpMethod: o.method || 'GET', queryStringParameters: o.q || {}, headers: o.cookie ? { cookie: o.cookie } : {}, body: o.body || null });
  const starts = () => [...MEM.keys()].filter((k) => k.startsWith('run/')).length;
  let fetched = 0;
  global.fetch = async () => { fetched += 1; return { ok: true, status: 202 }; };

  let r = await call({});
  assert.strictEqual(r.statusCode, 403); assert.ok(!leaks(r));
  r = await call({ q: { format: 'json' } });
  assert.strictEqual(r.statusCode, 403); assert.ok(!leaks(r));
  console.log('PASS no password stored: locked (403), nothing shown');

  const KEY = 'k'.repeat(10) + '0123456789abcdef0123';
  MEM.set('meta/key', KEY);
  for (const q of [{}, { run: 'r1' }, { format: 'json' }, { run: 'r1', format: 'json' }, { start: '1' }]) {
    r = await call({ q });
    assert.strictEqual(r.statusCode, 401, JSON.stringify(q)); assert.ok(!leaks(r), JSON.stringify(q));
  }
  r = await call({ cookie: 'pagelock=' + 'a'.repeat(64) });
  assert.strictEqual(r.statusCode, 401); assert.ok(!leaks(r));
  r = await call({ cookie: 'pagelock=' + KEY });
  assert.strictEqual(r.statusCode, 401, 'the raw password is not a valid cookie');
  console.log('PASS no cookie / forged cookie: login box only, for the report, ?run=, JSON and ?start=1');

  r = await call({ method: 'POST', body: 'key=wrong-password' });
  assert.strictEqual(r.statusCode, 401); assert.ok(!r.headers['set-cookie']); assert.ok(!leaks(r));
  r = await call({ method: 'POST', body: 'action=start' });
  assert.strictEqual(r.statusCode, 401); assert.strictEqual(starts(), 1); assert.strictEqual(fetched, 0);
  console.log('PASS wrong password refused (no cookie); a start without the cookie starts nothing');

  r = await call({ method: 'POST', body: 'key=' + encodeURIComponent(KEY) });
  assert.strictEqual(r.statusCode, 303);
  const setCookie = r.headers['set-cookie'];
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/.netlify/functions/', 'Max-Age=43200']) assert.ok(setCookie.includes(part), part);
  assert.ok(!setCookie.includes(KEY), 'the cookie never holds the password itself');
  const cookie = setCookie.split(';')[0];
  r = await call({ cookie });
  assert.strictEqual(r.statusCode, 200); assert.ok(r.body.includes(SECRET_SUBJECT)); assert.ok(!r.body.includes('n0nce-r1'));
  r = await call({ cookie, q: { format: 'json' } });
  assert.strictEqual(r.statusCode, 200); assert.ok(!r.body.includes('n0nce-r1'), 'nonce never shown');
  console.log('PASS right password: cookie is HttpOnly/Secure/SameSite=Strict (lib/page-lock), report shown, nonce never shown');

  r = await call({ cookie, q: { start: '1' } });
  assert.strictEqual(starts(), 1); assert.strictEqual(fetched, 0);
  r = await call({ cookie, method: 'POST', body: 'action=start&n=50' });
  assert.strictEqual(r.statusCode, 303); assert.strictEqual(starts(), 2); assert.strictEqual(fetched, 1);
  console.log('PASS a link (GET ?start=1) never starts a run; only the logged-in POST button does');
  for (const k of [...MEM.keys()]) if (k.startsWith('run/') && k !== 'run/r1') { const x = JSON.parse(MEM.get(k)); x.status = 'done'; MEM.set(k, JSON.stringify(x)); }
  r = await call({ cookie });
  assert.ok(r.body.includes('name="candidate"'), 'the rule-test button is on the page');
  r = await call({ cookie, method: 'POST', body: `action=start&candidate=${encodeURIComponent(candId)}&n=50&days=45` });
  assert.strictEqual(r.statusCode, 303); assert.strictEqual(fetched, 2);
  const newest = JSON.parse(MEM.get(`run/${decodeURIComponent(r.headers.location.split('run=')[1])}`));
  assert.strictEqual(newest.candidate, candId); assert.strictEqual(newest.variants.length, 3);
  assert.strictEqual(newest.variants[2].candidate, candId); assert.ok(!newest.variants[0].candidate && !newest.variants[1].candidate);
  assert.deepStrictEqual(newest.include, Object.keys(cand.mustInclude)); assert.strictEqual(newest.filter, cand.filter);
  console.log('PASS the rule-test button starts a 3-column run (current, again, new rule) with the known cases');

  // The background function refuses anything without the run's nonce.
  const bgh = require(fns + 'classifier-model-test-background').handler;
  for (const body of [{ run: 'r1' }, { run: 'r1', nonce: 'guess' }, {}]) {
    const out = await bgh({ body: JSON.stringify(body), queryStringParameters: {} });
    assert.strictEqual(out.statusCode, 403, JSON.stringify(body));
  }
  console.log('PASS background function: 403 without the right nonce');
  console.log('ALL PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
