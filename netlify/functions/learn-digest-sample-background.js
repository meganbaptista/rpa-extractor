// netlify/functions/learn-digest-sample-background.js
//
// ONE SAMPLE OF THE WEEKLY REVIEW, ON DEMAND (Megan, 2026-12-03: "show me one
// sample digest email as a draft, without sending"). Same digest as Monday's,
// with the inactive choices shown on rebuilt items, made as a Gmail DRAFT to
// megan@meganbaptista.com. Locked by a signed token ({ action: 'sample' }).
//   POST { "t": "<token>" }

const rt = require('./lib/intake-runtime');
const J = require('./lib/intake-job');
const gmail = require('./lib/gmail');
const { verify } = require('./lib/learn-token');
const { draftDigest } = require('./lib/learn-digest');

exports.handler = async (event) => {
  let body = {};
  try { body = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : {}; } catch { body = {}; }
  rt.connect(event);
  const store = rt.jobStore();
  const ok = await verify(store, body.t || (event.queryStringParameters || {}).t);
  if (!ok || ok.action !== 'sample') return { statusCode: 403 };
  const base = (process.env.URL || 'https://rpa-extractor.netlify.app').replace(/\/$/, '');
  try {
    const r = await draftDigest({ store, J, gmail, base, preview: true });
    await store.setJSON('learn/sample', { at: Date.now(), ...r });
  } catch (err) {
    await store.setJSON('learn/sample', { at: Date.now(), error: err.message });
  }
  return { statusCode: 202 };
};
