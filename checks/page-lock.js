// node checks/page-lock.js
// The password lock (lib/page-lock) on every page that shows real email:
// email-router-log, email-router-dryrun, classifier-model-test. Offline: fake
// Blobs, fake Gmail. For each page: no password stored, no cookie, a forged
// cookie, the raw password as a cookie, a wrong password: refused, and NOTHING
// is read (no Gmail call, no log read). Right password: the page works.
const assert = require('assert');
const path = require('path');
const fns = path.join(__dirname, '../netlify/functions/');

// Fake Blobs, one map per store name; installed before any page loads.
const STORES = new Map();
const memStore = ({ name }) => {
  if (!STORES.has(name)) STORES.set(name, new Map());
  const M = STORES.get(name);
  return {
    get: async (k, o) => { if (!M.has(k)) return null; const v = M.get(k); return o && o.type === 'json' ? JSON.parse(v) : v; },
    setJSON: async (k, v) => { M.set(k, JSON.stringify(v)); },
    list: async ({ prefix = '' } = {}) => ({ blobs: [...M.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
  };
};
const blobsPath = require.resolve('@netlify/blobs', { paths: [fns] });
require(blobsPath);
require.cache[blobsPath].exports = { ...require.cache[blobsPath].exports, getStore: memStore };

const SECRET = 'Re: private escrow subject 42';
const reads = [];
const gmail = require(fns + 'lib/gmail');
const msg = { id: 'm1', threadId: 't1', headers: { subject: SECRET, from: 'Agent <a@example.com>' }, bodyText: 'x', newestText: 'x', attachments: [] };
Object.assign(gmail, {
  listLabels: async () => { reads.push('gmail'); return []; },
  labelId: async () => { reads.push('gmail'); return 'L'; },
  listMessages: async () => { reads.push('gmail'); return [{ id: 'm1' }]; },
  getMessage: async () => { reads.push('gmail'); return msg; },
  getThreadLabelIds: async () => { reads.push('gmail'); return []; },
});
const shadowLog = require(fns + 'lib/shadow-log');
const rec = { at: new Date().toISOString(), mode: 'live', messageId: 'm1', threadId: 't1', subject: SECRET, from: 'Agent', branch: 'B', skip: false, deciding_rule: '', plannedLabel: 'Belle', classifier: null, applied: null };
shadowLog.recentFast = async () => { reads.push('log'); return [rec]; };
shadowLog.dailyAggregates = async () => { reads.push('log'); return {}; };
const router = require(fns + 'lib/email-router');
router.route = async () => ({ branch: 'B', skip: false, deciding_rule: 'x', reason: 'r', plannedLabel: 'Belle', classifier: null });
const dealSide = require(fns + 'lib/deal-side');
dealSide.status = async () => ({ configured: false });
global.fetch = async () => { reads.push('fetch'); return { ok: true, status: 202 }; };

const PAGES = {
  'email-router-log': require(fns + 'email-router-log').handler,
  'email-router-dryrun': require(fns + 'email-router-dryrun').handler,
  'classifier-model-test': require(fns + 'classifier-model-test').handler,
};
// Every way each page is used, actions included.
const QUERIES = {
  'email-router-log': [{}, { format: 'json' }, { days: '30' }],
  'email-router-dryrun': [{}, { format: 'json' }, { label: 'Buyer Disclosures' }, { q: 'subject:x' }, { phishing: '1' }, { inspections: '1' }, { inspections: '1', apply: '1' }],
  'classifier-model-test': [{}, { format: 'json' }, { run: 'r1' }, { start: '1' }],
};
const call = (h, o) => h({ httpMethod: o.method || 'GET', queryStringParameters: o.q || {}, headers: o.cookie ? { cookie: o.cookie } : {}, body: o.body || null });
const lock = () => STORES.get('page-lock') || (memStore({ name: 'page-lock' }), STORES.get('page-lock'));
const leaks = (r) => JSON.stringify(r).includes(SECRET);
const { tokenFor } = require(fns + 'lib/page-lock')._internal;

(async () => {
  const KEY = 'correct-horse-battery-staple-0123456789';

  // 1. No password stored: every page, every query, locked; nothing read.
  for (const [name, h] of Object.entries(PAGES)) {
    for (const q of QUERIES[name]) {
      reads.length = 0;
      const r = await call(h, { q });
      assert.strictEqual(r.statusCode, 403, `${name} ${JSON.stringify(q)}`);
      assert.ok(!leaks(r) && reads.length === 0, `${name} ${JSON.stringify(q)} read ${reads}`);
    }
  }
  lock().set('meta/key', 'short');
  for (const [name, h] of Object.entries(PAGES)) assert.strictEqual((await call(h, {})).statusCode, 403, `${name}: a password under 16 characters counts as none`);
  console.log('PASS no password stored (or too short): all 3 pages locked (403) for every query, nothing read');

  lock().set('meta/key', KEY);
  const forged = ['pagelock=' + 'a'.repeat(64), 'pagelock=' + KEY, 'pagelock=' + tokenFor('wrong-password-1234567'), 'cmt=' + tokenFor(KEY), 'other=1'];
  for (const [name, h] of Object.entries(PAGES)) {
    for (const q of QUERIES[name]) {
      for (const cookie of [null, ...forged]) {
        reads.length = 0;
        const r = await call(h, { q, cookie });
        assert.strictEqual(r.statusCode, 401, `${name} ${JSON.stringify(q)} cookie=${cookie}`);
        assert.ok(!leaks(r) && reads.length === 0, `${name} ${JSON.stringify(q)} cookie=${cookie} read ${reads}`);
        assert.ok(!r.headers['set-cookie']);
      }
    }
    reads.length = 0;
    const w = await call(h, { method: 'POST', body: 'key=wrong-password-1234567' });
    assert.strictEqual(w.statusCode, 401); assert.ok(!w.headers['set-cookie']); assert.ok(reads.length === 0 && !leaks(w));
    reads.length = 0;
    const s = await call(h, { method: 'POST', body: 'action=start' });
    assert.strictEqual(s.statusCode, 401); assert.ok(reads.length === 0);
  }
  console.log('PASS password set: no cookie, forged cookies, the raw password as a cookie, a wrong password, a POST without a cookie: all refused (401) on all 3 pages, nothing read');

  // 2. Right password.
  for (const [name, h] of Object.entries(PAGES)) {
    const r = await call(h, { method: 'POST', body: 'key=' + encodeURIComponent(KEY), q: name === 'email-router-dryrun' ? { inspections: '1', apply: '1', q: 'x' } : {} });
    assert.strictEqual(r.statusCode, 303, name);
    const sc = r.headers['set-cookie'];
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/.netlify/functions/', 'Max-Age=43200']) assert.ok(sc.includes(part), `${name} ${part}`);
    assert.ok(!sc.includes(KEY), 'the cookie never holds the password');
    if (name === 'email-router-dryrun') {
      assert.ok(!/apply/.test(r.headers.location), 'logging in never carries an apply=1 through');
      assert.ok(/inspections=1/.test(r.headers.location));
    }
  }
  const cookie = `pagelock=${tokenFor(KEY)}`;
  reads.length = 0;
  let r = await call(PAGES['email-router-log'], { cookie });
  assert.strictEqual(r.statusCode, 200); assert.ok(leaks(r)); assert.ok(reads.includes('log'));
  r = await call(PAGES['email-router-log'], { cookie, q: { format: 'json' } });
  assert.strictEqual(r.statusCode, 200); assert.ok(leaks(r));
  reads.length = 0;
  r = await call(PAGES['email-router-dryrun'], { cookie, q: { format: 'json' } });
  assert.strictEqual(r.statusCode, 200); assert.ok(leaks(r)); assert.ok(reads.includes('gmail'));
  r = await call(PAGES['classifier-model-test'], { cookie });
  assert.strictEqual(r.statusCode, 200);
  console.log('PASS right password: 303 with an HttpOnly/Secure/SameSite=Strict cookie (never the password), then all 3 pages work; login never carries apply=1 through');

  // 3. Changing the password logs the old cookie out.
  lock().set('meta/key', KEY + '-changed');
  for (const [name, h] of Object.entries(PAGES)) assert.strictEqual((await call(h, { cookie })).statusCode, 401, name);
  console.log('PASS a new password logs out the old cookie on all 3 pages');
  console.log('ALL PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
