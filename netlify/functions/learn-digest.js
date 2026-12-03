// netlify/functions/learn-digest.js
//
// PART 3, WEEKLY (Wednesday 8am Pacific, netlify.toml): the review, made as a
// Gmail DRAFT addressed to megan@meganbaptista.com only. Never sends.

const rt = require('./lib/intake-runtime');
const J = require('./lib/intake-job');
const gmail = require('./lib/gmail');
const { draftDigest } = require('./lib/learn-digest');

exports.handler = async (event) => {
  rt.connect(event);
  const base = (process.env.URL || 'https://rpa-extractor.netlify.app').replace(/\/$/, '');
  const r = await draftDigest({ store: rt.jobStore(), J, gmail, base });
  console.log(`[learn-digest] draft made: "${r.subject}" (${r.groups} change(s))`);
  return { statusCode: 200, body: JSON.stringify(r) };
};
