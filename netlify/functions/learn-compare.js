// netlify/functions/learn-compare.js
//
// PART 2, DAILY (Megan, 2026-12-02): compares every saved draft at least 24
// hours old with the reply actually sent in its thread, and saves the
// differences as pending learned corrections (lib/learn-compare). Scheduled in
// netlify.toml. Reads Gmail only; sends nothing.

const rt = require('./lib/intake-runtime');
const gmail = require('./lib/gmail');
const { compareDue } = require('./lib/learn-compare');

exports.handler = async (event) => {
  rt.connect(event);
  const done = await compareDue({ store: rt.jobStore(), gmail });
  console.log(`[learn-compare] ${done.length} compared${done.length ? `: ${done.join('; ')}` : ''}`);
  return { statusCode: 200, body: JSON.stringify({ compared: done }) };
};
