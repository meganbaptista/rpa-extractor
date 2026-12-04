// netlify/functions/email-router-log.js
//
// ============================================================================
// Shadow-log VIEWER for the Email Router (see EMAIL-ROUTER-SPEC.md).
// ============================================================================
// Reads the durable decision ledger (the 'email-router-shadow' Netlify Blobs
// store that shadow-log.js writes to) and renders it as a browser table, so you
// can review what the router decided WITHOUT scrolling ephemeral function logs.
// The Blobs store persists indefinitely; this just displays it. Read-only.
//
//   HTML (default):  /.netlify/functions/email-router-log
//   JSON:            /.netlify/functions/email-router-log?format=json
//   More rows:       /.netlify/functions/email-router-log?limit=500
//   More days:       /.netlify/functions/email-router-log?days=30  (daily summary, default 7)
//
// Columns: time, mode, branch, skip + which of the 14 rules fired, detected
// side, the label routing planned, the classifier's would-be assignee +
// confidence, what was actually applied (blank in shadow), sender, subject, and
// the reason. Every disagreement is attributable to the rule that drove it.
// ============================================================================

const shadowLog = require('./lib/shadow-log');
const render = require('./lib/shadow-render');
const pageLock = require('./lib/page-lock');

exports.handler = async function (event) {
  // Real email subjects and senders: locked (lib/page-lock), checked before anything is read.
  const lock = await pageLock.guard(event, { path: '/.netlify/functions/email-router-log' });
  if (lock) return lock;
  const q = (event && event.queryStringParameters) || {};
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 200, 1), 2000);
  // Daily summary: the last N days (default 7, ?days=30 for more). Closed days
  // are cached, so a normal load reads only today's records. See shadow-log.
  const days = Math.min(Math.max(parseInt(q.days, 10) || 7, 1), 60);
  const [records, dailyAggs] = await Promise.all([
    shadowLog.recentFast({ limit }),
    q.format === 'json' ? Promise.resolve(null) : shadowLog.dailyAggregates({ days, render }),
  ]);

  if (q.format === 'json') {
    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count: records.length, records }, null, 2) };
  }
  const html = render.page(records, {
    title: 'Email Router — shadow log',
    empty: 'No decisions logged yet. Enable EMAIL_ROUTER_ENABLED=true and wait for the poller.',
    dailyAggs,
  });
  return { statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: html };
};
