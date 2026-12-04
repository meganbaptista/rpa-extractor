// node checks/classifier-model-test.js
// The person-classifier model test, offline: fake Gmail, fake Anthropic API.
// 1. Live routing (no model given) sends exactly the request it always did.
// 2. A test model is sent its own id, more room, and falls back to tool_choice auto on a 400.
// 3. testOne strips routing-added labels, asks every model the same input, and reads the team's labels.
// 4. judge() scores right / sent-wrong / cleared-wrong / human / unlabelled.
process.env.ANTHROPIC_API_KEY = 'test';
const assert = require('assert');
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

  // 4. judge.
  const { judge, steadyCost } = require(fns + 'classifier-model-test')._internal;
  const J = (assignee, confidence, truth) => judge({ ok: true, assignee, person: ROSTER.some((p) => p.name === assignee) ? assignee : null, confidence }, truth, 0.7);
  assert.strictEqual(J(P1.name, 0.9, [P1.name]), 'right');
  assert.strictEqual(J(P1.name, 0.9, [P2.name, P1.name]), 'right');
  assert.strictEqual(J(P2.name, 0.9, [P1.name]), 'sent-wrong');
  assert.strictEqual(J('NO_TAG', 0.9, [P1.name]), 'cleared-wrong');
  assert.strictEqual(J(P2.name, 0.5, [P1.name]), 'human');
  assert.strictEqual(J('UNSURE', 0.9, [P1.name]), 'human');
  assert.strictEqual(J(P1.name, 0.9, []), 'unlabelled');
  assert.strictEqual(judge({ ok: false }, [], 0.7), 'error');
  const opus = steadyCost('claude-opus-4-8', { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 8000 });
  const h55 = steadyCost('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 8000 });
  assert.ok(Math.abs(opus - 0.014) < 0.0002, opus); assert.ok(h55 < opus / 40, h55);
  console.log('PASS scoring and cost per email');
  console.log('ALL PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
