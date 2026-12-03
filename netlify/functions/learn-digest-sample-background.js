// netlify/functions/learn-digest-sample-background.js
//
// A SAMPLE OF THE WEEKLY REVIEW, ON DEMAND (Megan, 2026-12-03). Locked by a
// signed token ({ action: 'sample' }). POST { "t": "<token>", "example": true }
//   example: true  -> the review built from clearly labeled EXAMPLE data
//                     (lib/learn-example), subject marked [EXAMPLE DATA];
//   otherwise      -> the real review, exactly as Monday's would be.
// Made as a Gmail DRAFT to megan@meganbaptista.com, or no draft when nothing is
// approvable. The result is kept under learn/sample.

const rt = require('./lib/intake-runtime');
const J = require('./lib/intake-job');
const gmail = require('./lib/gmail');
const { verify } = require('./lib/learn-token');
const { buildDigest, draftDigest, DIGEST_TO } = require('./lib/learn-digest');
const { EXAMPLE_CORRECTIONS, EXAMPLE_COUNTS } = require('./lib/learn-example');

exports.handler = async (event) => {
  let body = {};
  try { body = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : {}; } catch { body = {}; }
  rt.connect(event);
  const store = rt.jobStore();
  const ok = await verify(store, body.t);
  if (!ok || ok.action !== 'sample') return { statusCode: 403 };
  const base = (process.env.URL || 'https://rpa-extractor.netlify.app').replace(/\/$/, '');
  try {
    let r;
    if (body.example) {
      // The example review is saved under its own date key so it never mixes with a real week.
      const d = await buildDigest({ store: { ...store, setJSON: (k, v) => store.setJSON(k.replace('learn/weekly/', 'learn/weekly-example/'), v), get: store.get.bind(store), list: store.list.bind(store) }, J, base, corrections: EXAMPLE_CORRECTIONS, counts: EXAMPLE_COUNTS });
      r = d.skip ? { skipped: 'nothing to approve' } : await gmail.createDraft({ to: DIGEST_TO, subject: `[EXAMPLE DATA] ${d.subject}`, htmlBody: `<p style="color:#b45309;margin:0 0 10px 0"><strong>EXAMPLE DATA: made-up deals, for a sample only.</strong></p>${d.html}` }).then((x) => ({ draftId: x && x.id, subject: `[EXAMPLE DATA] ${d.subject}` }));
    } else {
      r = await draftDigest({ store, J, gmail, base });
    }
    await store.setJSON('learn/sample', { at: Date.now(), example: !!body.example, ...r });
  } catch (err) {
    await store.setJSON('learn/sample', { at: Date.now(), error: err.message });
  }
  return { statusCode: 202 };
};
